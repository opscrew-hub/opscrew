# A mail server: mailcow

OpsCrew can set up [mailcow](https://mailcow.email/), a complete mail server, on a server of its
own: mailboxes, webmail, spam and virus filters, and a web page to manage them. OpsCrew runs
mailcow's own installer from a release it pins, replaces the admin password mailcow is published
with before anything is open to the internet, writes the DNS records mail needs, and copies its
data in [snapshots](snapshots.md).

mailcow has the server to itself. Three of its containers can control the whole server, so OpsCrew
puts no app beside it and refuses a server that runs other containers. Mailboxes, aliases and
further mail domains are made on mailcow's own web page.

## What you need

- **A repository of its own** for the plan. OpsCrew builds and deploys no code from it.
- **A domain** whose DNS you can change. OpsCrew writes the records when the domain is on
  [Cloudflare](cloudflare.md), and prints them for you otherwise.
- **A server** with 6 GiB of memory (mailcow advises 8 GiB for about 5 to 10 users) and 20 GiB of
  free disk before any mail. OpsCrew sizes a server it creates for that.
- **Outgoing port 25**, without which the server receives mail but can't send any to other mail
  servers. Read [Sending mail](#sending-mail-port-25-and-reverse-dns) before you choose a provider.

A [server you already have](own-server.md) also needs:

- Ubuntu 22.04 or newer, or Debian 11 to 13, on an x86-64 or ARM64 processor. It can't be a
  container itself (LXC, OpenVZ).
- 1 GiB of swap.
- Nothing else on mailcow's ports, and no other containers.
- `ufw` and `firewalld` turned off: mailcow manages the server's firewall rules itself. Your
  provider's firewall can stay.

OpsCrew checks all of this first and changes nothing when something is missing.

## Installing it

Name the mail server in `opscrew/declared.yaml`:

```yaml
schemaVersion: 1
mailServer:
  runtime: mailcow
  hostname: mail.example.com
  domain: example.com
  timezone: Europe/Berlin
```

`hostname` is the server's own name, and `domain` the first domain it has mailboxes for. Then run
the usual steps:

```bash
npx opscrew interview
npx opscrew design
npx opscrew provision
```

`provision` asks for your approval of each plan by itself:

1. **The server,** its firewall and the address record of `mail.example.com`.
2. **mailcow.** Its plan names the release and the commit, which OpsCrew checks before anything of
   it runs. The installer runs as root. Until mailcow refuses its published admin password, its web
   and mail ports answer only on the server itself.
3. **The mail domain's DNS records.** They come last, because mailcow makes the DKIM key.

The ports open to the internet are 25, 80, 110, 143, 443, 465, 587, 993, 995 and 4190, and SSH. A
setup that stops on the way goes on from there when you run `npx opscrew provision` again.

The server's name can't be changed once mailcow is installed: `provision` and `destroy` stop when
`hostname` in `opscrew/plan.yaml` differs from the installed one, and the DNS records stay as they are.
The mail domain can't be changed by editing `opscrew/plan.yaml` either: OpsCrew doesn't notice such an edit,
and would look for the mail records at the wrong domain. Add further domains on mailcow's web page.

### The DNS records

| Record | What for |
|---|---|
| `A` and `AAAA` of `mail.example.com` | The server's address, never behind a proxy |
| `MX` of `example.com` | Mail for the domain goes to the server |
| `CNAME` of `autodiscover` and `autoconfig` | Mail programs find their settings |
| `TXT` with SPF | The server may send for the domain |
| `TXT` at `_dmarc` | What other servers do with mail that fails the checks |
| `TXT` at `dkim._domainkey` | The key mailcow signs mail with |

A record that is already there and isn't OpsCrew's gets a plan of its own, which you approve by
typing its name, for example `MX example.com`. Without that approval the record stays as it is. An
SPF record you have is kept, with the mail server's addresses added to it. When the server gets a
new address, the next `provision` changes them there. In a script, run
`npx opscrew provision --plan-only` once mailcow is installed: it prints each plan's hash and what
to add to the command, for example:

```bash
npx opscrew provision --approve <hash> --confirm MX --confirm example.com
```

**SPF.** A new SPF record ends in `-all`: only the mail server may send for the domain. When the
domain had an MX record before, it ends in `~all` instead, so that mail from what already sends for
it isn't refused. Add those services to the record, then change `~all` to `-all`. OpsCrew leaves your
change alone.

**DMARC.** A DMARC record you already have stays as it is. Otherwise OpsCrew sets `p=none` when the
domain had an SPF or MX record before, because something else, such as a newsletter service, may
send mail for it, and `p=quarantine` when it had neither. The output says which one was set.
`p=none` only watches. Once every service that sends for the domain is in its SPF record or signs
with DKIM, change the record's `p=none` to `p=quarantine`, which puts mail that fails in the
recipient's spam folder. OpsCrew leaves your change alone.

## First login

Open `https://mail.example.com/admin` and log in as `admin`. The password is the `adminPassword` in
`mailcow_secrets.json`, in the app's folder under `~/.opscrew` on the computer that ran provision;
the output of `provision` names the file. The [recovery copy](secrets-recovery.md) holds it too.

The first certificate can take a few minutes. Then make your mailboxes under **E-Mail**,
**Configuration**, and read them at `https://mail.example.com/SOGo` or in any mail program.

**To change the admin password,** change it on mailcow's page. OpsCrew's copy then no longer works;
`provision`, `verify` and `status` say so, and never set the password back. Keep the new one
yourself, or put it in that file as `adminPassword` (20 to 128 letters and digits) so that the
recovery copy holds it. `opscrew rotate` doesn't change mailcow's passwords.

## Sending mail: port 25 and reverse DNS

Many providers close outgoing port 25 on new servers. Until it is open, the server receives mail but
can't send any to other mail servers. **Reverse DNS** must lead the server's address back to
`mail.example.com`, or other mail servers may refuse its mail.

OpsCrew says what your provider documents on both before you approve anything. It doesn't ask the
provider for either, so do that yourself:

<!-- opscrew:generated outgoing-mail-table -->
| Provider | Outgoing port 25 | Reverse DNS |
|---|---|---|
| [Hetzner Cloud](hetzner.md) | [On request](https://docs.hetzner.com/cloud/servers/faq/). Ports 25 and 465 are closed; after one month and a paid first invoice you can ask for them to be opened with a limit request, which is decided case by case. | Set it to the mail server's name on the server's IP address, through the provider's console or API. |
| [DigitalOcean](digitalocean.md) | [Closed](https://docs.digitalocean.com/support/why-is-smtp-blocked/). Ports 25, 465 and 587 are closed on every Droplet. | It follows the Droplet's name when that is a full host name, so rename the Droplet to the mail server's name. ([its page](https://docs.digitalocean.com/products/networking/dns/how-to/manage-records/)) |
| [Contabo](contabo.md) | [Open](https://help.contabo.com/en/support/solutions/articles/103000280507-is-there-a-limit-to-how-many-emails-can-be-sent-from-my-server-). Contabo limits a server to about 25 mails a minute. | Set it to the mail server's name on the server's IP address, through the provider's console or API. |
| [OVHcloud](ovhcloud.md) | [On request](https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/faq-pci). Port 25 is closed on Public Cloud instances until support opens it; in Local Zones no mail can be sent. | Ask the provider |
| [Kamatera](kamatera.md) | [Open](https://www.kamatera.com/faq/answer/do-you-restrict-port-25/). | Ask support for it in a ticket; Kamatera sets conditions, such as the domain's website being hosted there. ([its page](https://www.kamatera.com/faq/answer/do-you-offer-reverse-dns-lookup/)) |
| [Akamai Cloud (Linode)](linode.md) | [On request](https://techdocs.akamai.com/cloud-computing/docs/send-email). Ports 25, 465 and 587 are closed on some new accounts; a support request opens them, and asks for the server's DNS and reverse DNS first. | Set it to the mail server's name on the server's IP address, through the provider's console or API. |
| [Vultr](vultr.md) | [On request](https://docs.vultr.com/support/products/compute/why-is-smtp-blocked). Open a support ticket that says what you send mail for. | Set it to the mail server's name on the server's IP address, through the provider's console or API. |
| [Scaleway](scaleway.md) | [On request](https://www.scaleway.com/en/docs/instances/how-to/send-emails-from-your-instance/). Ports 25, 465 and 587 are closed until SMTP is enabled on the server's security group, which may need a validated account. | Set it to the mail server's name on the server's IP address, through the provider's console or API. ([its page](https://www.scaleway.com/en/docs/instances/how-to/configure-reverse-dns/)) |
| [UpCloud](upcloud.md) | [On request](https://upcloud.com/docs/guides/sending-email-smtp-best-practices/). Ask support, which verifies your identity and payment first; a trial account can't have it opened. | Set it to the mail server's name on the server's IP address, through the provider's console or API. |
| [IONOS Cloud](ionos.md) | OpsCrew doesn't know: ask the provider | Ask the provider |
| [netcup](netcup.md) | OpsCrew doesn't know: ask the provider | Ask the provider |
| [Proxmox VE](proxmox.md) | OpsCrew doesn't know: ask the provider | Ask the provider |
| [OVHcloud VPS](ovhcloudvps.md) | [Open](https://docs.ovhcloud.com/en/guides/bare-metal-cloud/virtual-private-servers/vps-faq). OVHcloud can close it when it detects spam from the server. | Set it to the mail server's name on the server's IP address, through the provider's console or API. |
<!-- /opscrew:generated -->

For a server from anyone else, ask whoever provides it.

Then check everything:

```bash
npx opscrew verify
```

It checks the DNS records, reverse DNS, the certificates on the web and mail ports, mailcow's
containers, that the published admin password is refused, and whether the server reaches other mail
servers on port 25.

## Snapshots

```bash
npx opscrew snapshot                          # a copy of the mail server, now
npx opscrew snapshot schedule on --every daily   # from the next provision
npx opscrew snapshot offsite on --to r2       # an encrypted copy of each off the server
npx opscrew provision                         # puts the last two on the server
```

A snapshot runs mailcow's own backup while the mail server works: the mail, the key that encrypts
it, the mailboxes and settings, the spam filter's data and the queue. OpsCrew adds what that backup
leaves out: `mailcow.conf` and the files mailcow's documentation has you add, such as
`docker-compose.override.yml`. The schedule, the number kept and the
[off-server copy](snapshots.md#an-encrypted-copy-off-the-server) work as they do for an app.

- It is one whole: `--skip` is refused.
- It leaves out links among the files you added, which mailcow's containers can't follow. Copy the
  file itself into mailcow's folder instead.
- It doesn't hold changes you made to mailcow's own files, other than the sender lists its web page
  edits. Make changes in the override files its documentation names instead.
- A restore can't take back a setting in `mailcow.conf` whose value could run as a command, such as
  one with a space and no quotes: mailcow's scripts run that file. OpsCrew names those settings when
  you take the snapshot. Put each value in single quotes, then take another one. For a scheduled
  snapshot, the restore names them before you approve it.
- mailcow's backup runs in a helper image that mailcow doesn't pin to a version, so the server uses
  the one mailcow publishes at that moment.
- **[Restore drills](snapshots.md) are refused,** by hand and on a schedule: mailcow's containers
  and ports have fixed names, so a second one can't run next to the first to try a snapshot in.

## Restoring

```bash
npx opscrew restore 20261223T100000Z
npx opscrew restore 20261223T100000Z --from offsite --key-file <your age key>
```

A restore replaces everything on the mail server with the snapshot. Mail that came or was sent
since then is lost, with every mailbox, password and setting changed since. You approve it by
typing the app's name.

**Restore only snapshots you trust.** A snapshot can hold a `docker-compose.override.yml`, and
whoever writes that file can start containers with full control of the server. OpsCrew checks that
it opens no port, not what else it does.

1. OpsCrew checks the snapshot against the mail server: every part is there, it has the same host
   name, and its mailcow is the same release or an older one. A snapshot of a newer mailcow is
   refused until you update the server.
2. It checks on the server that the snapshot is undamaged, holds only what it should and fits on the
   disk, and that every folder its files go into is a plain one, not a link. If not, nothing is
   changed or copied.
3. It copies what is there now into a snapshot of its own, named after the one you restore:
   `20261223T100000Zbefore1`. If that copy fails, nothing is changed. It makes no such copy when
   mailcow doesn't run, or after an earlier restore that stopped halfway: there is nothing whole to
   copy then. OpsCrew says so before you approve.
4. It checks the snapshot again, since the copy takes room too, then puts every port on the server
   itself, so nobody reaches the mail server, and stops mailcow.
5. It replaces the data and starts mailcow.
6. It checks again that mailcow refuses its published admin password, and only then opens the ports.

Other mail servers usually try again for a few days, so mail sent to you meanwhile arrives later.

**On a new server,** run `npx opscrew provision` first, then restore the off-server copy onto the
fresh mailcow. Run `npx opscrew provision` once more when the restore says that the DKIM key
changed, so that its DNS record matches.

**If a restore stops halfway,** the ports stay on the server itself: no mail comes in and none goes
out. The error says what to run, and so does `npx opscrew status`:

- `npx opscrew restore <id>` again, which starts over from the snapshot;
- or `npx opscrew restore <id>before1`, which puts back what was there before.

`provision` changes nothing on mailcow until one of them is finished. If the data was restored but
the ports are still closed, `npx opscrew provision` checks the password and opens them.

What to expect after a restore:

- The admin password is the snapshot's. If you changed it since, OpsCrew says that its copy no
  longer works.
- Mail that waited in the queue when the snapshot was taken is sent again, also if it went out
  since.
- Settings whose value could run as a command are left out: the server keeps its own, and OpsCrew
  names them for you to set again. Only one of the four database settings (`DBNAME`, `DBUSER`,
  `DBPASS` and `DBROOT`) stops the restore, before anything changes.
- Files you added to mailcow's folder after the snapshot stay.
- A `docker-compose.override.yml` that would open a port of its own is set aside, as
  `docker-compose.override.yml.restored`.

## Updating mailcow

OpsCrew installs mailcow and leaves its updates to mailcow's own updater, which moves to the newest
stable release. `npx opscrew status` says when there is one. Take a snapshot first:

```bash
npx opscrew snapshot
```

Then, as root on the server:

```bash
cd /opt/mailcow-dockerized
./update.sh
```

Run `npx opscrew verify` afterwards. OpsCrew accepts the newer release and never puts the older one
back. The snapshot puts the mail and settings back onto the updated mailcow; it doesn't undo the
update.

## Removing it

```bash
npx opscrew destroy
```

A server OpsCrew created is deleted with all its mail and snapshots. On your own server the mail
stays unless you add `--delete-data`. Either way you type the app's name to approve it. Copies off
the server stay where they are: OpsCrew lists them under "What remains", with how to delete them.

It lists the DNS records it removes and the ones it leaves, such as an SPF record you extended. When
mailcow's records took the place of others, it prints what they were and how to put them back; it
doesn't put them back by itself. If OpsCrew added the mail server to your own SPF record, it names
the parts to take out, so that senders you added since stay. The old values are kept on the computer
that ran provision, so run `destroy` there.

## What doesn't work with a mail server

These commands refuse a mail server and say what to do instead: `rollback`, `promote`, `retarget`,
`cloudflare move`, `adapt`, `advise`, `logs`, `start`, `stop`, `restart`, `workflows update`,
`values set`, `values unset`, `env add`, `env set`, `dns`, `vpn`, `secure --close-public-ssh`,
`secure --open-public-ssh`, `db promote`, `db replica rebuild`, `addon enable`, `portainer enable`,
`portainer disable` and `runner host add`.

`domain buy` and `domain connect` take only the domain that holds the mail server's own mail domain;
`opscrew provision` then writes its DNS records. OpsCrew can't rename a mail server or bring in the
mail of an existing one either.
