# Your domain on Cloudflare, and several apps in one zone

When your app's domain is on [Cloudflare](https://www.cloudflare.com/), OpsCrew protects every hostname of the app with OpsCrew's
rules in your Cloudflare zone. You can put several OpsCrew apps under one domain (`shop.example.com`,
`api.example.com`, `status.example.com`) and in one Cloudflare account: each app gets the same
protection, your own rules stay yours, and removing one app leaves the others as they are.

## The rules OpsCrew keeps in your zone

OpsCrew keeps one rule of its own of each kind in the zone, two in Redirect Rules, whatever the
number of apps:

- **"OpsCrew: block probes for secrets and admin panels"**, in **Security → WAF → Custom rules**.
  Cloudflare blocks requests for paths that bots probe for: `/.env`, `/.git`, `/wp-admin`,
  `/wp-login.php`, `/xmlrpc.php` and `/phpmyadmin`. They never reach your server.
- **"OpsCrew: block probes for secrets and admin panels (WordPress sign-in left open)"**, in the
  same place, only once the zone has a WordPress site. Its ref is
  `opscrew-block-probes-wordpress`. It lists the hostnames of OpsCrew's
  [WordPress sites](php-runtimes.md#the-edges-probe-rule) and blocks `/.env`, `/.git`,
  `/xmlrpc.php` and `/phpmyadmin`, leaving `/wp-admin` and `/wp-login.php` open so the site's
  owner can sign in.
- **"OpsCrew: block probes for secrets and admin panels (WordPress sign-in and xmlrpc.php left
  open)"**, in the same place, only once the zone has a WordPress site with
  [`security.wordpressXmlrpc: true`](php-runtimes.md#xmlrpcphp). Its ref is
  `opscrew-block-probes-wordpress-xmlrpc`. It lists those sites' hostnames and blocks `/.env`,
  `/.git` and `/phpmyadmin`, leaving `/xmlrpc.php` open as well, for Jetpack and the WordPress
  mobile apps.
- **"OpsCrew: block probes for secrets and admin panels (at the start of the path only)"**, in the
  same place, only once the zone has an app with [`security.probeRule: root`](declared-app.md#security).
  Its ref is `opscrew-block-probes-root`. It lists those apps' hostnames and blocks the common
  rule's six paths only at the start of the path. It also blocks them in a path a server may read
  as one of them, such as `//.env` or `/a//../.env`.

  A hostname is in one of the four probe rules, never two; turning a setting on or off moves the
  app's hostnames from one rule to the other on the next `npx opscrew provision`.
- **"OpsCrew: verify the origin certificate (Full (strict) TLS)"**, in **Rules → Configuration
  Rules**. Cloudflare checks your server's certificate when it connects to it. Apps served through
  a [Cloudflare Tunnel](https://www.cloudflare.com/products/tunnel/), and apps in your own [Portainer](https://www.portainer.io/), do not need it.
- **"OpsCrew: redirect plain HTTP to HTTPS"**, in **Rules → Redirect Rules**, once a site is on
  [Cloudflare's hosting](cloudflare-hosting.md#plain-http). It sends `http://` on the site's domain
  to `https://` with a 301, path and query kept.
- **"OpsCrew: redirect www to the domain"**, in **Rules → Redirect Rules**, only once a site on
  [Cloudflare's hosting](cloudflare-hosting.md#www) has `www`. It sends `www.<domain>`, over HTTP or
  HTTPS, to `https://<domain>` with a 301.

Each rule lists the hostnames of every OpsCrew app in the zone. Each app adds only its own
hostnames, remembers them in `.opscrew/cloudflare.json` on your computer, and later removes only
those. So the zone uses one rule slot for each of OpsCrew's rules, whether it has one OpsCrew app or
twenty. A zone with WordPress sites uses one more WAF custom-rule slot, for the second probe rule, and
another once one of them leaves `xmlrpc.php` open, for the third. Apps with
`security.probeRule: root` use one more, whatever their number. Cloudflare's Free plan has five WAF
custom-rule slots in a zone; the Cloudflare plan says when an app needs one more, and provision stops
before any change when none is left.

**Your own rules are never touched.** OpsCrew does not change, reorder or delete any rule it did not
create. It adds its rule after the rules already in the zone, and it creates a zone's rules of a
kind only when the zone has none of that kind yet. Rule kinds OpsCrew does not use, such as cache
rules, are never read or changed, and it reads the redirect rules only for a site on Cloudflare's
hosting.

## The Cloudflare plan

Every `npx opscrew provision` first shows a **Cloudflare plan for your zone**: for each rule, the
hostnames of this app it adds or removes, and whether it creates or deletes OpsCrew's rule. Other
apps' hostnames are not listed one by one; the plan only says how many there are. The plan ends
with its hash. OpsCrew changes nothing in Cloudflare until you approve that exact plan, and it
asks before the infrastructure plan. When the app's hostnames are already in place, the plan says
so, nothing in Cloudflare changes and nothing is asked. `npx opscrew dns` shows a Cloudflare plan
too when the app's hostnames change (also after `npx opscrew domain connect` or
`npx opscrew domain buy` switched the domain): it removes the old ones and adds the new ones.

Just before it writes, OpsCrew reads the rule again. If it changed since the plan, for example
because you deployed another app into the same zone at the same moment, OpsCrew stops without
changing anything. Run the command again for a new plan.

In scripts, the Cloudflare plan's hash is one more `--approve`:

```bash
npx opscrew provision --plan-only --yes      # prints every plan's hash and the command to run
npx opscrew provision --approve <Cloudflare plan hash> --approve <infrastructure hash> --yes
```

`--yes` never approves the Cloudflare plan. A Cloudflare plan that deletes OpsCrew's rule (when the
last app's hostnames leave it) also needs the app's name: type it when the command asks in a
terminal. In a script, the command `npx opscrew provision --plan-only` prints already carries
`--confirm <app name>`. `npx opscrew dns` has no `--confirm`: run it in a terminal, or use
`npx opscrew provision` in the script.

When Portainer gets a subdomain and the account has no one-time PIN login yet (see below), the
infrastructure plan needs the login that the Cloudflare plan adds. In a script, the first
`--plan-only` then prints only the Cloudflare plan's hash. The run that approves it applies it and
stops at the infrastructure plan, printing its hash for the next run. In a terminal, OpsCrew simply
asks for one plan after the other.

From [Claude Code](https://claude.com/product/claude-code), the OpsCrew plugin shows the same Cloudflare plan, and you approve it in a dialog
(typing the app's name when the plan deletes OpsCrew's rule). Claude cannot approve it for you.

## Sharing a Cloudflare account between apps

[Cloudflare Access](https://www.cloudflare.com/zero-trust/products/access/) (used for a Cloudflare Tunnel's SSH hostname, for Portainer on a subdomain and for
Portainer's Cloudflare redeploys) needs the account's **[Zero Trust](https://developers.cloudflare.com/cloudflare-one/) organization**. Portainer's login
on a subdomain also needs the account's **one-time PIN login**, which sends a code by email.
Every app in the account shares both. OpsCrew creates them in the Cloudflare plan only when they
are missing, reuses them when they are there (also when you set them up yourself), and never
changes or deletes them. They cost nothing.

To move the zone, with every OpsCrew app in it, to another Cloudflare account, see
[Moving your app to another Cloudflare account](cloudflare-move.md).

## Limits

- **Rule slots.** Each Cloudflare plan allows only so many rules of each kind in a zone: Free 5
  custom rules and 10 configuration rules, Pro 20 and 25, Business 100 and 50, Enterprise 1,000
  and 300. The Free plan also allows 10 redirect rules (single redirects); for the other plans, see
  **Rules → Redirect Rules** in the dashboard, which shows how many the zone has left. OpsCrew needs one slot of each kind for all its apps together. When the zone's slots are
  all used by your own rules, OpsCrew stops before changing anything and says how many rules the
  zone's plan allows. Delete or merge one of your rules, or move the zone to a higher plan.
- **Hostnames per rule.** Cloudflare accepts rule expressions of up to 4,096 characters, which is
  about 60 to 100 hostnames, depending on their length. OpsCrew counts before it plans and stops
  with a plain message when one more app would not fit. Give the app fewer hostnames, or destroy
  OpsCrew apps in the zone you no longer need.

## A hostname another app already uses

OpsCrew never takes a hostname from another app. When this app's hostname is already in OpsCrew's
rule but this app did not add it, OpsCrew stops, changes nothing and says so. This happens when
another OpsCrew app uses that hostname, or when the app that added it is gone without a
`destroy` (for example, its project folder was deleted). To free the hostname:

- If the other app still exists, run `npx opscrew destroy` in its project, or give this app
  another hostname.
- If the other app is gone, open the rule in the Cloudflare dashboard (**Security → WAF → Custom
  rules**, **Rules → Configuration Rules** or **Rules → Redirect Rules**), remove the hostname from its list and save. Then
  run the command again.

If `.opscrew/cloudflare.json` is damaged, copy it back from the computer that deployed the app.
If it is lost, delete it and remove the app's hostnames from OpsCrew's rules in the dashboard;
OpsCrew then adds them again as for a new app.

## When someone changes OpsCrew's rule

`npx opscrew drift` reports when one of this app's hostnames is missing from a rule, when OpsCrew's
rule is gone, and when someone changed the rule beyond its hostnames (its action, its paths, its
setting, or turned it off). The next `npx opscrew provision` adds a missing hostname back after you
approve it, and recreates a deleted rule with this app's hostnames (other apps add theirs on their
next provision). OpsCrew never overwrites a rule someone changed in another way: it shows what
differs and how to put it back, and changes nothing until you have.

## Removing an app

`npx opscrew destroy` removes only this app's hostnames from OpsCrew's rules, as part of what it
shows before you type the app's name. When no other OpsCrew app is left in a rule, it deletes the
rule, and also the zone's rule list of that kind when OpsCrew created it and nothing else is in
it. The other apps in the zone keep their protection, their tunnels and their Access logins. The
account's Zero Trust organization and one-time PIN login always stay.

## Environments in one zone

Each of an app's [environments](environments.md) is protected like an app of its own: staging's
hostnames (`staging.example.com`) join the same OpsCrew rules, each environment's provision
shows its own Cloudflare plan, and each remembers its hostnames in its own record
(`.opscrew/environments/<env>/cloudflare.json`; prod's stays `.opscrew/cloudflare.json`).
Every environment needs hostnames of its own: design refuses one that another environment of the
app already uses, and the Cloudflare plan one that another app has
(see [A hostname another app already uses](#a-hostname-another-app-already-uses)).
`npx opscrew destroy --env staging` removes only staging's
hostnames, and prod keeps its protection. An environment [on your computer](localhost.md) uses no
Cloudflare at all.

## Streaming and MCP (`/mcp`) endpoints

When an app serves a remote **MCP Streamable HTTP** or Server-Sent Events (SSE) endpoint behind
Cloudflare (for example `https://<domain>/mcp`):

- **SSL/TLS Full (strict):** Already enforced by OpsCrew's `opscrew-strict-tls` configuration rule
  and origin mTLS; keep the DNS record proxied (orange cloud) and never downgrade TLS.
- **Avoid Bot Fight / WAF HTML challenges:** Non-browser MCP clients expect JSON/SSE (and a `401`
  JSON response when unauthenticated), not a Cloudflare HTML challenge page.
  - On **paid plans**, **Super Bot Fight Mode** and managed challenges can be skipped via a
    user-owned rule in **Security → WAF → Custom rules**: add a **Skip** rule matching your
    hostname and `http.request.uri.path eq "/mcp"` (or a dedicated service-token path). OpsCrew
    never touches your own custom rules.
  - On **Free plans**, **Bot Fight Mode** does not run on the Ruleset Engine and **cannot** be
    bypassed or skipped with WAF custom rules or Page Rules — turn Bot Fight Mode off if it
    challenges API or MCP clients.
- **No buffering or HTML rewriting:** Keep HTML-rewriting features (Email Obfuscation, Rocket
  Loader, Automatic HTTPS Rewrites) off for `/mcp`, and ensure any custom rate-limit rules allow
  MCP `initialize` handshakes and SSE reconnects.
- **100 s origin read timeout (Error 524):** Cloudflare's default origin read timeout closes an
  idle proxied connection with
  [Error 524](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-524/)
  if the origin sends no bytes for **100 seconds** (Enterprise plans can configure a longer
  timeout). Your application should send periodic SSE keepalive frames during long-running tool
  calls and idle listeners.
- **Proxy headers and flushing:** See
  [Streaming and MCP endpoints](reverse-proxy.md#streaming-and-mcp-mcp-endpoints) for the headers
  and streaming behavior OpsCrew's edge proxy preserves between Cloudflare and your app.

## Cloudflare token permissions

Give your `CLOUDFLARE_API_TOKEN` these permissions for the zone:

- Zone → Zone → Read
- Zone → DNS → Edit
- Zone → Zone WAF → Edit (the probe block)
- Zone → Config Rules → Edit (the strict TLS rule)
- Zone → SSL and Certificates → Edit ([origin protection](origin-protection.md))
- Zone → Zone Settings → Edit (the [minimum TLS version](tls-and-caa.md#the-minimum-tls-version))

For a site on [Cloudflare's hosting](cloudflare-hosting.md#the-tokens), also add Account → Workers
Scripts → Edit (the Worker and its custom domains) and Zone → Single Redirect → Edit (the
redirect rules). Its deploy workflow uses a second token with only Account →
Workers Scripts → Edit.

Where the app uses Cloudflare Access (tunnel mode on your own server, Portainer on a subdomain or
Portainer's Cloudflare redeploys), also add Account → Access: Organizations, Identity Providers, and Groups →
Edit, plus the tunnel and Access permissions listed in
[Deploy to a server you already have](own-server.md#cloudflare-token-permissions) and
[Deploy to a Portainer you already run](portainer-target.md#the-tokens-and-what-they-may-do).

`npx opscrew init` reads the rule lists and names the permission that is missing.
