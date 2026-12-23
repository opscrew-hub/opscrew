# Research: mailcow on a dedicated server (103, issue #362)

Official sources only, read on **2026-12-23**. "Unverified" means no official source read confirms
it. Nothing was downloaded or run; scripts were read as text.

- **MC** = `https://github.com/mailcow/mailcow-dockerized/blob/2026-12a`
- **MD** = `https://docs.mailcow.email` (page paths as in `mailcow/mailcow-dockerized-docs`)

## 1. Release and licence

- Latest release **`2026-12a`** (2026-12-17), commit
  `2dbcac6c142f57ee4f2e1ebb7f8fade0b1900be4`. <https://github.com/mailcow/mailcow-dockerized/releases>
- Licence **GPL-3.0**. <https://github.com/mailcow/mailcow-dockerized/blob/master/LICENSE>
- Monthly releases `YYYY-MM`, fixes as `a`, `b`, `c`. Branches: `master` (stable), `nightly`,
  `legacy` (ended 02/2026). MD `/maintenance/update/`

## 2. System requirements

MD `/getstarted/prerequisite-system/`, `/getstarted/install/`

| Item | Requirement |
|---|---|
| RAM | minimum 6 GiB + 1 GiB swap; 8 GiB advised for about 5 to 10 users; `SKIP_CLAMD=y`, `SKIP_FTS=y` save memory |
| CPU, disk | 1 GHz; 20 GiB without mail |
| Architecture | x86_64, ARM64 |
| OS | Debian 11 to 13, Ubuntu 22.04+, AlmaLinux 8 and 9, Rocky 9; Alpine 3.19+ with adjustments |
| Docker | Engine 24.0.0 or newer (Docker's own packages, not the distribution's); Compose 2.0 or newer |
| Packages | git, openssl, curl, awk, sha1sum, grep, cut, jq |
| SELinux | optional: `container-selinux` and `"selinux-enabled": true` in `daemon.json` |
| Not supported | OpenVZ, Virtuozzo, LXC, other container platforms, NAS devices. KVM, ESX, Hyper-V are fine |
| Conflicts | any other mail service or listener on 25, 80, 110, 143, 443, 465, 587, 993, 995, 4190; `firewalld` and `ufw`; Debian 13 upgrades may install Exim on port 25 |
| Clock | NTP synchronised |

## 3. Install without a terminal

The documented steps: clone to `/opt/mailcow-dockerized` (`umask 0022`), `./generate_config.sh`,
`docker compose pull`, `docker compose up -d`. MD `/getstarted/install/`

`generate_config.sh` (MC `/generate_config.sh`, `/_modules/scripts/ipv6_controller.sh`):

| Variable or flag | Effect |
|---|---|
| `MAILCOW_HOSTNAME` | the server's FQDN (not the mail domain); two-label names ask to confirm |
| `MAILCOW_TZ` | time zone |
| `MAILCOW_BRANCH` | `master`, `nightly`, `legacy`; otherwise it asks, then `git checkout -f` |
| `SKIP_CLAMD` | asked only when RAM is 2.5 GiB or less |
| `MAILCOW_DBPASS`, `MAILCOW_DBROOT`, `MAILCOW_REDISPASS` | preset secrets; else random |
| `ENABLE_IPV6` | `false` skips the Docker IPv6 setup |
| `FORCE` | answers yes to editing `/etc/docker/daemon.json`, which **restarts Docker** |
| `--dev` / `-d` | keeps the checked-out branch: no prompt, no checkout |

- It needs `.env` to be a link to `mailcow.conf`, and asks before overwriting a config.
- It has no flag for SKIP_LETS_ENCRYPT, bindings or the API key: edit `mailcow.conf` afterwards,
  before the first `up`.
- **Pinning.** No tag option. Checking out the tag and running `--dev` avoids the branch checkout.
  On a detached HEAD the script's `@{upstream}` lookups fail (it has no `set -e`), so a local branch
  at the tag with an upstream is safer. **Unverified by running it.**
- Images are pinned by tag (not digest) in `docker-compose.yml`; `ofelia:latest`,
  `memcached:alpine` and the backup script's `backup:latest` float.

`mailcow.conf` (mode 600). **Secrets:** `DBPASS`, `DBROOT`, `REDISPASS`,
`SOGO_URL_ENCRYPTION_KEY`, and when set `API_KEY`, `API_KEY_READ_ONLY`, `DOVECOT_MASTER_PASS`,
DNS-provider credentials for DNS-01, `SPAMHAUS_DQS_KEY`, `WATCHDOG_NOTIFY_WEBHOOK`. The rest is
settings: hostname, ports and binds, `SKIP_*`, `ADDITIONAL_SAN`, networks.

### First admin and API key

- First login `admin` / **`moohoo`** at `https://<host>/admin`. It is inserted only when the admin
  table is empty. MD `/getstarted/install/`, MC `/data/web/inc/init_db.inc.php`
- No install option sets another password. Ways to change it before exposure:
  1. Set `API_KEY` and `API_ALLOW_FROM=172.22.1.1,127.0.0.1`, keep `HTTP_BIND`/`HTTPS_BIND` on
     `127.0.0.1` for the first start, then `POST /api/v1/edit/admin`. The handler exists
     (MC `/data/web/json_api.php`) but the call is **not in the API reference**; unverified by
     running it.
  2. `helper-scripts/mailcow-reset-admin.sh -y` makes a random password. It uses `docker exec -it`
     (fails without a terminal), prints the password, and puts the database password in process
     arguments. MC `/helper-scripts/mailcow-reset-admin.sh`
- Binding the web ports to loopback hides the web login; mail ports do not take the admin login.
- **API key:** `API_KEY` (read-write), `API_KEY_READ_ONLY`; characters `a-z A-Z 0-9 -`; ignored
  without a valid `API_ALLOW_FROM`; applied when PHP-FPM starts; sent as `X-API-Key`. From the host
  through the published port the source is the gateway `172.22.1.1`.
  MD `/manual-guides/mailcow-UI/u_e-mailcow_ui-api/`
- Domains, mailboxes and DKIM keys have API calls (`/api/v1/add/domain`, `add/mailbox`,
  `add/dkim`). MC `/data/web/api/openapi.yaml`

## 4. Ports

MD `/getstarted/prerequisite-system/`

| Direction | Ports |
|---|---|
| In | TCP 25, 465, 587 (SMTP); 143, 993 (IMAP); 110, 995 (POP3); 4190 (Sieve); 80, 443 |
| Loopback only | 19991 (doveadm), 13306 (SQL), 7654 (Redis) |
| Out | TCP 25, 465 to anywhere; 80, 443 (GitHub, Docker Hub, feeds); 873; TCP and UDP 53; UDP 11445, 11335; ICMP to the public resolvers of Cloudflare, Google and Quad9 |

`update.sh` pings first; `--skip-ping-check` when ICMP is blocked.

## 5. DNS

MD `/getstarted/prerequisite-dns/`

| Record | Value | When |
|---|---|---|
| A (AAAA) `mail.<domain>` | server address | **before start** (ACME) |
| PTR, IPv4 and IPv6 | `MAILCOW_HOSTNAME` | before sending; some providers require it before opening port 25 |
| MX `@` | `10 mail.<domain>.` | before receiving |
| CNAME `autodiscover`, `autoconfig` | the mail host | before or after; a certificate name is added only if it resolves |
| TXT `@` (SPF) | e.g. `v=spf1 mx a -all` (the page's example) | before sending |
| TXT `dkim._domainkey` | from the UI/API | **after** the domain is added |
| TXT `_dmarc` | e.g. `v=DMARC1; p=reject; rua=mailto:...` | after DKIM |
| SRV `_autodiscover`, `_imaps`, `_submission`, ... | the mail host | optional |
| TLSA | from the UI's DNS check; needs DNSSEC | optional; publish both key types |

## 6. TLS

MD `/post_installation/firststeps-ssl/`, `/post_installation/reverse-proxy/r_p/`

- `acme-mailcow` gets Let's Encrypt certificates by HTTP-01 (port 80 must reach it) or DNS-01
  (`ACME_DNS_CHALLENGE=y`, provider credentials). Names: the hostname, `autodiscover.*`,
  `autoconfig.*`, `ADDITIONAL_SAN`.
- Switches: `SKIP_LETS_ENCRYPT` (only in `mailcow.conf`), `SKIP_HTTP_VERIFICATION`,
  `SKIP_IP_CHECK`, `ACME_KEY_TYPE`, `ENABLE_SSL_SNI`.
- A reverse proxy is optional: bind HTTP(S) to loopback (not 8081, 9081, 65510). A proxy that
  terminates TLS must copy certificates into `data/assets/ssl` and restart postfix, dovecot and
  nginx, because SMTP and IMAP need them. Proxies outside private ranges go into
  `TRUSTED_PROXIES`, or netfilter bans the proxy.
- On a dedicated server mailcow's own ACME is the simplest: no proxy, no copy hook.

## 7. Firewall

- `netfilter-mailcow` (privileged, host network) bans addresses after failed logins. It creates a
  `MAILCOW` chain with a jump at the top of `input` and `forward`, using nftables or iptables
  (iptables-legacy is deprecated). MC `/data/Dockerfiles/netfilter/main.py`,
  `modules/NFTables.py`
- It also adds a rule isolating the mailcow network; `DISABLE_NETFILTER_ISOLATION_RULE=n` keeps it.
- **`ufw` and `firewalld` are documented as problematic: disable them.** Published ports bypass
  `INPUT`, so own rules belong in `DOCKER-USER` / forward.
  MD `/getstarted/prerequisite-system/`
- A provider firewall outside the server (stateful) needs only the inbound ports. A stateless one
  (Hetzner Robot) also needs return traffic rules.
- **Open relay risk:** with `ENABLE_IPV6=false` on a host with public IPv6, Docker's proxy hands
  IPv6 connections to Postfix from a trusted internal address. Keep IPv6 enabled or set
  `"userland-proxy": false`. MC `/_modules/scripts/ipv6_controller.sh`

## 8. Updates

MC `/update.sh`, MD `/maintenance/update/`

- Flags: `-f`/`--force` ("unattended, but unsupported, use at own risk"), `-c`/`--check`
  (exit 0 available, 3 none), `--check-tags`, `--prefetch`, `--skip-start`, `--skip-ping-check`,
  `--stable`, `--nightly`, `--legacy`, `--gc`, `--ours`.
- **Cannot be pinned to a tag.** It first replaces `update.sh` and `_modules` from
  `origin/<branch>`, commits local changes, merges the upstream branch (`-X theirs`), stops every
  container, migrates `mailcow.conf`, pulls images, starts, deletes old images.
- `--force` also skips the major-release notes question and deletes old images without asking.
  It refuses branch switches.
- A path still has `read ... < /dev/tty` ("Press any key") that `--force` does not guard; its
  behaviour without a terminal is unverified.
- It may edit `/etc/docker/daemon.json` and restart Docker; it can reset the Git remote to the
  official one. `post_update_hook.sh` runs at the end.
- **Rollback only with a database backup:** check out the "Before update on ..." commit, restore
  the database, `pull`, `up -d`. The old release cannot use the newer database.

## 9. Backup and restore

MC `/helper-scripts/backup_and_restore.sh`, MD `/backup_restore/b_n_r-backup/`, `b_n_r-restore/`

- Backup, unattended:
  `MAILCOW_BACKUP_LOCATION=/abs/path [THREADS=n] ./helper-scripts/backup_and_restore.sh backup all [--delete-days N]`.
  Components: `vmail`, `crypt`, `redis`, `rspamd`, `postfix`, `mysql`, `all`.
- The folder must exist (else it asks) and be readable and traversable by "others" (the script
  refuses otherwise). The backups hold mail keys and `mailcow.conf`, so protect the **parent**
  folder.
- Covers the six volumes and copies `mailcow.conf` into each backup folder. It does not cover `data/conf` overrides or
  `data/assets/ssl`. Encrypted mail needs `crypt` together with `vmail`. DKIM keys are in Redis
  (unverified from these sources).
- Restore has **no flags**: it asks for a numbered restore point and dataset, confirms the database
  step, and offers a resync. A script can only feed answers on standard input, which is fragile.
- Restore on another host: install mailcow and start it empty first, same `MAILDIR_SUB`. The
  database step takes `DBNAME`, `DBUSER`, `DBPASS`, `DBROOT` from the backed-up `mailcow.conf`.
  Across architectures only the `rspamd` data is skipped.

## 10. Outgoing port 25 and reverse DNS

| Provider | Outgoing 25 | How it is lifted | PTR through API |
|---|---|---|---|
| Hetzner Cloud | blocked (25 and 465) | limit request after one month and a paid invoice; case by case ([FAQ](https://docs.hetzner.com/cloud/servers/faq/)) | yes, `change_dns_ptr` ([spec](https://docs.hetzner.cloud/cloud.spec.json)) |
| DigitalOcean | blocked (25, 465, 587) | no process documented ([page](https://docs.digitalocean.com/support/why-is-smtp-blocked/)) | PTR follows the Droplet's name when it is an FQDN ([DNS records](https://docs.digitalocean.com/products/networking/dns/how-to/manage-records/)) |
| Vultr | blocked | support ticket with use case ([page](https://docs.vultr.com/support/products/compute/why-is-smtp-blocked)) | yes, `POST /v2/instances/{id}/ipv4/reverse` ([API](https://www.vultr.com/api/)) |
| Linode (Akamai) | restricted on some new accounts (25, 465, 587) | support request; asks for rDNS and more ([page](https://techdocs.akamai.com/cloud-computing/docs/send-email)) | yes ([update RDNS](https://techdocs.akamai.com/linode-api/reference/put-linode-ip)) |
| OVHcloud VPS | open (may be blocked after spam detection) | `POST /ip/{ip}/spam/{ipSpamming}/unblock` ([VPS FAQ](https://docs.ovhcloud.com/en/guides/bare-metal-cloud/virtual-private-servers/vps-faq), [antispam](https://docs.ovhcloud.com/en/guides/bare-metal-cloud/dedicated-servers/antispam-best-practices)) | yes, `POST /ip/{ip}/reverse` ([API](https://eu.api.ovh.com/v1/ip.json)) |
| OVHcloud Public Cloud | blocked (Local Zones: no SMTP at all) | support ([FAQ](https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/faq-pci)) | same `/ip` call; for instances unverified |
| Scaleway | blocked (25, 465, 587) | "Enable SMTP" on the security group; may need a validated account ([how-to](https://www.scaleway.com/en/docs/instances/how-to/send-emails-from-your-instance/)) | console documented ([how-to](https://www.scaleway.com/en/docs/instances/how-to/configure-reverse-dns/)); API call unverified |
| UpCloud | blocked; trials cannot lift it | support, with identity and payment verification ([guide](https://upcloud.com/docs/guides/sending-email-smtp-best-practices/)) | yes, `PATCH /1.3/ip_address/{ip}` `ptr_record` ([API](https://developers.upcloud.com/1.3/10-ip-addresses/)) |
| Contabo | no block documented; about 25 mails a minute ([limit](https://help.contabo.com/en/support/solutions/articles/103000280507-is-there-a-limit-to-how-many-emails-can-be-sent-from-my-server-)) | not needed | yes, `/v1/dns/ptrs/{ipAddress}` ([API](https://api.contabo.com/api-v1.yaml)) |
| Kamatera | not blocked ([FAQ](https://www.kamatera.com/faq/answer/do-you-restrict-port-25/)) | not needed | no: support ticket, with conditions such as the domain's website being hosted there ([FAQ](https://www.kamatera.com/faq/answer/do-you-offer-reverse-dns-lookup/)) |
| IONOS VPS / Cloud Servers | blocked | ask support; FQDN hostname, PTR and SPF must exist first ([help](https://www.ionos.com/help/server-cloud-infrastructure/firewall-policies/unblocking-port-25-for-sending-emails/)) | unknown for VPS; the Cloud DNS reverse API is IONOS Cloud's ([docs](https://docs.ionos.com/cloud/network-services/cloud-dns/api-how-tos/create-and-manage-reverse-dns)) |

## 11. Risks

From MC `/docker-compose.yml`:

| Container | Privilege |
|---|---|
| `netfilter-mailcow` | **privileged**, **host network**, `/lib/modules` read-only |
| `dockerapi-mailcow` | **Docker socket** (mounted `:ro`, which does not limit API calls), `label=disable` |
| `ofelia-mailcow` | **Docker socket**, `label=disable`, image `ofelia:latest` |
| `dovecot-mailcow`, `postfix-mailcow` | `NET_BIND_SERVICE` |

- A compromise of any of the first three is root on the server: give mailcow a **server of its
  own**, with no other app and no shared runner.
- The installer and updater are root scripts from a moving branch, may rewrite Docker's daemon
  configuration and restart it.
- The known default password until changed; secrets in `mailcow.conf` and in backups.
