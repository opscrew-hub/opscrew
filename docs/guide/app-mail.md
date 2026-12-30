# Your app's email: a test, and DKIM and DMARC

`opscrew mail test` sends one email through the mail settings your app has on its server, and says
how far it came. `opscrew mail dns` sets the DKIM record or the DMARC policy for a mail server you
run as an app. For mailcow, which OpsCrew installs and whose records it writes itself, see
[A mail server: mailcow](mail-server.md).

## Sending a test email

```bash
npx opscrew mail test --to you@example.com --tls starttls \
  --vars host=SMTP_HOST,port=SMTP_PORT,from=MAIL_FROM,username=SMTP_USER,password=SMTP_PASS
```

- **`--to`** is the address the email goes to.
- **`--tls`** is `starttls` (usually port 587) or `implicit`, TLS from the start (usually port 465).
  Without TLS nothing is sent, and the server's certificate must be valid for its name.
- **`--vars`** names your app's own variables that hold the settings, never their values. For a mail
  server without a login, leave `username` and `password` out. `from` may be an address or
  `Shop <no-reply@example.com>`.

`--app` and `--env` choose [another app](several-apps.md) and
[another environment](environments.md).

OpsCrew starts one small container on your app's server, in the app's own network. It reads those
variables from the app's env file, logs in to the mail server, sends one email with a fixed subject
and text, and is removed within 30 seconds. Nothing on the server changes. The server downloads the
container's image when it doesn't have it, and removes it again afterwards.

The email comes from your server, not from your computer, so the test also finds a mail port your
server's provider blocks.

### What it tells you

Only how far it came, and the mail server's three-digit code when it gave one:

| Stage | When the test stops there |
| --- | --- |
| `dns` | The mail server's name has no address. |
| `connect` | Nothing answers at that port, or the mail server turned the connection away or ended it. Many server providers block outgoing mail ports. |
| `tls` | There is no safe connection: no TLS at that port, or a certificate that isn't valid for the name. |
| `auth` | The mail server refused the login (often code 535), or offers no login by PLAIN or LOGIN. |
| `send` | The mail server didn't take the message, for example because it may not come from that address. Without a code, the connection ended before the mail server answered, so the email may have been delivered. |

When the mail server took the email, the test ends at `send` with exit code 0. It can still land in
the spam folder. When the test stops earlier, the exit code is 1.

The login, the addresses and the mail server's own words are never shown, logged or put in a report.

### Approving it

An email goes out, so OpsCrew asks first. In a script, look at the test and then approve its hash:

```bash
npx opscrew mail test … --plan-only          # shows the test and its hash, sends nothing
npx opscrew mail test … --approve <hash>     # sends the email
```

The hash covers the address, the encryption, the variables' names, the app and the environment. With
another of these, OpsCrew refuses it. The same test has the same hash each time.

With `--report <file>`, the report has the answer in `mailTest`, and the same in words in `summary`:

```json
"mailTest": { "stage": "auth", "ok": false, "code": 535 }
```

`mailTest` is there only when the test ran: not with `--plan-only`, and not when OpsCrew refused the
test or got no answer from it. `code` is there only when the mail server gave one.

### Where it works

For an app on a server: one OpsCrew created at a [cloud server provider](index.md#cloud-server-providers),
[your own](own-server.md) or [one at home](home-hosting.md), or an [AWS](aws.md) server. It
refuses an app in a Docker Swarm, on a Portainer, a Kubernetes cluster, a managed cloud, a hosting
account or your own computer, and mailcow. There, have the app send a message itself and read
[its logs](logs-and-status.md).

On a server of your own, OpsCrew's login must be able to read the app's env file: connect as `root`
or with a user that has passwordless `sudo`.

## Setting DKIM and DMARC

For an app of yours that is a mail server (its plan opens a [public mail port](public-ports.md)) and
whose domain is on [Cloudflare](cloudflare.md):

```bash
npx opscrew mail dns --dkim "mail=v=DKIM1; k=rsa; p=MIIB…"   # the public key, under the selector mail
npx opscrew mail dns --dmarc quarantine                      # none, quarantine or reject
```

- **`--dkim <selector>=<record>`** is the selector and the whole public record your mail server
  shows you, on one line or in the quoted parts it prints. OpsCrew takes it only with a whole public
  key (RSA or Ed25519). Never give the private key.
- **`--dmarc`** says what other servers do with mail that claims to be from your domain and fails its
  checks: `none` takes it, `quarantine` puts it in the spam folder, `reject` refuses it. Before
  `quarantine` or `reject`, make sure that everything that sends mail for the domain is in its SPF
  record or signs with DKIM. In a DMARC record that is there already, only the policy changes.

**The mail domain** is the name above the app's own: `example.com` for an app at `mail.example.com`.
For an app at `example.com` itself, it's `example.com`. OpsCrew writes only
`<selector>._domainkey` and `_dmarc` there, one record at a time.

### Approving it

OpsCrew shows the record before it writes it. In a script:

```bash
npx opscrew mail dns --dmarc quarantine --plan-only          # shows the record and the plan's hash
npx opscrew mail dns --dmarc quarantine --approve <hash>     # writes it
```

When the record changed since you looked, the hash no longer matches and nothing is written.

A record OpsCrew didn't make is replaced only when you type its name. So is a DKIM record that
another app OpsCrew deployed uses, such as mailcow in the same domain: its mail would no longer pass
DKIM. In a script, `--plan-only` prints the flags for it:

```bash
npx opscrew mail dns --dmarc quarantine --approve <hash> --confirm DMARC --confirm _dmarc.example.com
```

OpsCrew keeps the old value on your computer, in the project's folder under `~/.opscrew/projects`,
in `mail_dns_replaced.json`.

OpsCrew refuses to change a record while the domain or the app is being moved. A
[move to another Cloudflare account](cloudflare-move.md) copies these records with your own.

`opscrew destroy` leaves these records. Delete them at Cloudflare when the mail server is gone.

### A domain that isn't on Cloudflare

OpsCrew changes nothing and shows the exact record to add where the domain's DNS is.
