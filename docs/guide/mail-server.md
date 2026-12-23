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
SPF record you have is kept, with the mail server added to it. In a script, run
`npx opscrew provision --plan-only` once mailcow is installed: it prints each plan's hash and what
to add to the command, for example:

```bash
npx opscrew provision --approve <hash> --confirm MX --confirm example.com
```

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

Many providers close outgoing port 25 on new servers. OpsCrew says what yours documents before you
approve anything, and never asks the provider for you:

| Provider | Outgoing port 25 |
|---|---|
| [Contabo](https://help.contabo.com/en/support/solutions/articles/103000280507-is-there-a-limit-to-how-many-emails-can-be-sent-from-my-server-) | Open, about 25 mails a minute |
| [DigitalOcean](https://docs.digitalocean.com/support/why-is-smtp-blocked/) | Closed, with no documented way to open it. Ports 465 and 587 are closed too |
| [Hetzner](https://docs.hetzner.com/cloud/servers/faq/) | Closed. After one month and a paid first invoice you can ask for it with a limit request, decided case by case |
| [Kamatera](https://www.kamatera.com/faq/answer/do-you-restrict-port-25/) | Open |
| [Linode](https://techdocs.akamai.com/cloud-computing/docs/send-email) | Closed on some new accounts. A support request opens it and asks for the server's DNS and reverse DNS first |
| [OVHcloud Public Cloud](https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/faq-pci) | Closed until support opens it; not possible in Local Zones |
| [OVHcloud VPS](https://docs.ovhcloud.com/en/guides/bare-metal-cloud/virtual-private-servers/vps-faq) | Open; OVHcloud can close it when it detects spam |
| [Scaleway](https://www.scaleway.com/en/docs/instances/how-to/send-emails-from-your-instance/) | Closed until you enable SMTP on the server's security group, which may need a validated account |
| [UpCloud](https://upcloud.com/docs/guides/sending-email-smtp-best-practices/) | Closed until support opens it, after checking your identity and payment; not for trial accounts |
| [Vultr](https://docs.vultr.com/support/products/compute/why-is-smtp-blocked) | Closed until you open a support ticket |
| Any other, or your own server | OpsCrew doesn't know: ask whoever provides it |

**Reverse DNS** must lead the server's address back to `mail.example.com`, or other mail servers may
refuse its mail. OpsCrew doesn't set it:

- At most of these providers you set it on the server's IP address, in the console.
- At DigitalOcean it follows the Droplet's name: rename the Droplet to `mail.example.com`.
- At Kamatera you ask support.
- For any other provider, and for OVHcloud Public Cloud, ask how it is set.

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
- It doesn't hold changes you made to mailcow's own files, other than the sender lists its web page
  edits. Make changes in the override files its documentation names instead.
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

1. OpsCrew checks the snapshot against the mail server: every part is there, it has the same host
   name, and its mailcow is the same release or an older one. A snapshot of a newer mailcow is
   refused until you update the server.
2. It copies what is there now into a snapshot of its own, named after the one you restore:
   `20261223T100000Zbefore1`. If that copy fails, nothing is changed.
3. It puts every port on the server itself, so nobody reaches the mail server.
4. It replaces the data and starts mailcow.
5. It checks again that mailcow refuses its published admin password, and only then opens the ports.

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
stays unless you add `--delete-data`. Either way you type the app's name to approve it, and copies
off the server stay where they are.

It lists the DNS records it removes and the ones it leaves. When mailcow's records took the place of
others, or your SPF record was changed, it prints what they were and how to put them back; it
doesn't put them back by itself. The old values are kept on the computer that ran provision, so run
`destroy` there.

## What doesn't work with a mail server

These commands refuse a mail server and say what to do instead: `rollback`, `promote`, `retarget`,
`cloudflare move`, `adapt`, `advise`, `logs`, `start`, `stop` and `restart`. OpsCrew can't rename a
mail server or bring in the mail of an existing one either.
