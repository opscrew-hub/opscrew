# The reverse proxy: Caddy, nginx or OpenLiteSpeed, and your own rules

Every OpsCrew app on a server sits behind one shared edge in `/srv/edge`: a reverse proxy that
serves HTTPS, and [kamal-proxy](https://github.com/basecamp/kamal-proxy) behind it, which switches deploys without downtime. The proxy is
**[Caddy](https://caddyserver.com/)** by default, **[nginx](https://nginx.org/)** with
[certbot](https://certbot.eff.org/), or **[OpenLiteSpeed](https://openlitespeed.org/)** with
certbot, if you prefer one of them. Whichever you choose, you can add your own rules for each app.

## Choosing the proxy

Set `target.edge` in `opscrew/plan.yaml`, then run `npx opscrew provision`:

```yaml
target:
  provider: hetzner
  edge: nginx # or openlitespeed, or caddy, the default
```

When you choose nginx or OpenLiteSpeed, remove `target.caddyMemoryMb` from the plan if it has one
(design writes it for a small site): only Caddy takes it ([Caddy's memory](#caddys-memory)).

Visitors get the same protections from all three:

- TLS 1.2 and 1.3 only, and HTTP redirected to HTTPS;
- the same security headers: `Strict-Transport-Security: max-age=31536000; includeSubDomains`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN` and
  `Referrer-Policy: strict-origin-when-cross-origin`, and no server version (see
  [your app's own headers](#your-apps-own-headers));
- WebSockets, Server-Sent Events (SSE), MCP Streamable HTTP (`/mcp`), and long requests (up to 300
  seconds): Caddy sets `flush_interval -1`, nginx sets `proxy_buffering off;`, and OpenLiteSpeed
  proxies streaming responses directly with page caching off (see
  [Streaming and MCP endpoints](#streaming-and-mcp-mcp-endpoints));
- a refusal for hostnames the server does not serve (a 403 page on OpenLiteSpeed);
- uploads: no limit on Caddy; on nginx up to `app.maxBodyMb` in `opscrew/plan.yaml` (100 MB unless
  you change it); on OpenLiteSpeed up to 2 GB, the same for every app on the server.

An app in [your Portainer](portainer-target.md) always uses Caddy in its stack.
[OpenLiteSpeed](#openlitespeed) has limits of its own.

**One proxy per server.** Every OpsCrew app on a server shares the same proxy. When the server
already holds other OpsCrew apps, provision refuses a different choice before changing anything.
While the server holds only this app, the proxy can be switched: the plan shows the switch and the
short interruption it causes (a few seconds for proxied hostnames, under a minute for DNS-only ones,
while the new proxy gets its certificates). Switching several apps at once is not supported yet.

## Caddy's memory

Caddy gets 128 MB of memory by default, with no swap beyond it. It needs more with more traffic and more open connections. When it runs out, the system stops it, and every site on the server goes down until it restarts. Five busy apps on one server used about 55 MB, so 128 MB leaves room for a typical server. Raise it when Caddy uses more than about three quarters of its limit at busy times (`docker stats opscrew-edge-caddy-1` on the server shows both), or when it was stopped for lack of memory (`docker inspect -f '{{.State.OOMKilled}}' opscrew-edge-caddy-1` says `true`). To give it more, set `target.caddyMemoryMb` in `opscrew/plan.yaml`, then run `npx opscrew provision`; the next deploy puts it live:

```yaml
target:
  provider: hetzner
  caddyMemoryMb: 256 # whole MB, from 64 to 4096; 128 when absent
```

- **A small site alone on its server** gets 64 MB. When the app is the only OpsCrew app on the server, with no previews there, and the interview sized it for under 1,000 users a month, design writes `caddyMemoryMb: 64`, so a static site still fits a 1 GB server. A later design takes it away once the app is sized for more users, or, on [your own server](own-server.md), once it finds another OpsCrew app there, and Caddy goes back to 128 MB. A second app's first deploy lifts Caddy to 128 MB on the server at once (below), and while other apps share the server, provision, [`advise`](advise.md) and turning on [monitoring](monitoring.md) count Caddy at 128 MB or more, whatever this app's plan says. Any other value you set is yours, and design keeps it: to keep 128 MB on a small site, set `caddyMemoryMb: 128`. A small site designed before Caddy's default became 128 MB has no such value: run `npx opscrew design` again to keep its Caddy at 64 MB.
- **Several apps on one server** share its Caddy, which gets the largest value among them. Setting it in one app's plan is enough: while another OpsCrew app has a site on the server, a deploy of an app with a smaller value, or none, keeps the server's larger one, and says so. The apps' deploys never switch it back and forth.
- **To lower it**, lower it in the plan. While the server holds only this app, its next deploy lowers it. With other apps there, lower it in every app's plan on the server, then edit `mem_limit` and `memswap_limit` under `caddy` in `/srv/edge/compose.yaml` on the server to the new value: the next deploy of any of them applies it.
- **Only the app's own server runs Caddy.** Servers that run only [web copies](scaling.md) or [services placed on them](split-placement.md) have none, so the value applies to the app's server alone.
- **In [your Portainer](portainer-target.md)**, the Caddy in the app's stack gets the value; each app's stack has its own.
- **nginx and OpenLiteSpeed** have no Caddy: plans with `target.edge: nginx` or `openlitespeed` refuse `target.caddyMemoryMb`.

Design, provision and [`advise`](advise.md) count the value when they check the server's memory.

## Your app's own headers

On Caddy, your app may send its own `X-Content-Type-Options`, `X-Frame-Options` or
`Referrer-Policy`, for example a stricter `Referrer-Policy: no-referrer`: Caddy then passes your
app's value on and adds OpsCrew's only to the answers that have none.
`Strict-Transport-Security` is always OpsCrew's: Caddy replaces your app's value with it. Caddy
also removes `Server` and `X-Powered-By` from every answer, so visitors don't see which server
or framework runs the app.

On nginx and OpenLiteSpeed, the proxy always sends OpsCrew's values of these headers.

## Certificates

- **Proxied hostnames** use a [Cloudflare](https://www.cloudflare.com/) origin certificate on every
  proxy; see [origin protection](origin-protection.md).
- **DNS-only hostnames with Caddy:** Caddy gets and renews the certificates itself.
- **DNS-only hostnames with nginx or OpenLiteSpeed:** certbot gets the first certificate during the
  first deploy, checks for renewal twice a day and renews 45 days before expiry. After a renewal
  the proxy checks its configuration and reloads, without dropping requests. You do nothing.

With nginx or OpenLiteSpeed, if the first certificate cannot be obtained, for example because the
domain does not point at the server yet, the deploy says why and keeps the site on plain HTTP until
the next deploy (Caddy keeps trying by itself). When you hit
[Let's Encrypt](https://letsencrypt.org/)'s rate limit (after repeated failed deploys), the message names the limit and when to
try again. `npx opscrew status`, `verify` and `secure` warn 30 days before a certificate expires,
with certbot's reason when its renewal keeps failing. See also
[CAA records](tls-and-caa.md#caa-records).

## Your own rules

Put rules for one app in its additions file, in the proxy's own syntax:

- Caddy: `opscrew/proxy/additions.caddy`, imported inside the app's site;
- nginx: `opscrew/proxy/additions.nginx`, included in the app's HTTPS `server` block;
- OpenLiteSpeed: `opscrew/proxy/additions.openlitespeed`, included at the end of the app's virtual
  host.

For example, a header and a redirect with Caddy:

```caddy
header /docs/* Cache-Control "public, max-age=3600"
redir /old-pricing /pricing 301
```

The same with nginx (a `location` passes its requests on to the app's upstream `<app>-kamal-proxy` with `proxy_pass`, where `<app>` is your `app.name` in `opscrew/plan.yaml`):

```nginx
location /docs/ {
    add_header Cache-Control "public, max-age=3600";
    proxy_pass http://<app>-kamal-proxy;
}
location = /old-pricing { return 301 /pricing; }
```

The same with OpenLiteSpeed: each `context` sends its requests on to the app with `type proxy` and
`handler <app>-kamal-proxy`:

```text
context /docs/ {
  type                    proxy
  handler                 <app>-kamal-proxy
  extraHeaders            <<<END_extraHeaders
Header set Cache-Control "public, max-age=3600"
  END_extraHeaders
}
context /old-pricing {
  type                    proxy
  handler                 <app>-kamal-proxy
  rewrite {
    enable                1
    rules                 <<<END_rules
RewriteRule ^ /pricing [R=301,L]
    END_rules
  }
}
```

Commit the file; the next `npx opscrew provision` and deploy put it live. Before any change,
OpsCrew checks it three ways, and an addition that fails any of them is refused with its line and
the reason, while the running configuration stays as it was:

1. **OpsCrew's rules** allow only the directives listed below, and refuse among them anything
   unsafe: TLS settings (OpsCrew manages TLS), admin or status endpoints, traffic sent anywhere but
   the app, another app's hostnames, files served from the server, includes, scripting, Caddy
   placeholders that read files or the environment, and request logs sent off the server.
2. **The proxy's own checker** (`caddy validate`, `nginx -t` or `openlitespeed -t`) on your
   computer when [Docker](https://www.docker.com/) is there, and always in the deploy job before
   anything is uploaded.
3. **[gixy-ng](https://gixy.getpagespeed.com/)**, an nginx configuration analyser, when it is installed on your computer.

A file for another proxy (an `additions.nginx` on a Caddy server, for instance) is refused with
how to convert it.

### What additions may contain

| Proxy | Allowed |
|---|---|
| nginx | `location`, `if`, `add_header`, `proxy_set_header` (at server level), `proxy_hide_header`, `proxy_redirect`, `proxy_pass` (to the app only), `proxy_intercept_errors`, the `proxy_*_timeout` settings, `proxy_buffering`, `proxy_request_buffering`, `error_page`, `return`, `rewrite`, `break`, `internal`, `limit_req` (with a zone named `opscrew_…`), `limit_req_status`, `allow`, `deny`, `client_max_body_size`, `expires`, `etag`, `charset` and the `gzip` settings |
| Caddy | `header`, `request_header`, `redir`, `rewrite`, `uri`, `respond`, `error`, `abort`, `handle`, `handle_path`, `route`, `handle_response`, `encode`, `basic_auth`, `request_body`, `reverse_proxy` (to the app only), `copy_response`, `copy_response_headers`, and `@name` matchers on path, header, method, query, host, client address and protocol |
| OpenLiteSpeed | `context` blocks with `type proxy` and `handler <app>-kamal-proxy`, and in them `extraHeaders` (`Header`, `RequestHeader`), `rewrite` (`enable`, `inherit`, `rules` with `RewriteCond` and `RewriteRule`), `accessControl` (`allow`, `deny`), `addDefaultCharset`, `enableExpires`, `expiresDefault` and `expiresByType` |

Anything else is refused as "not supported in additions yet". Tell OpsCrew if you need a directive
that is missing.

## OpenLiteSpeed

OpenLiteSpeed runs from LiteSpeed's official image, `litespeedtech/openlitespeed`, pinned by its
digest. Its admin console is off, and nothing names the server: no `Server` header, and OpsCrew's
own error pages. Before every reload OpsCrew checks that each certificate the configuration names
is there, and runs `openlitespeed -t`; when either fails, the running configuration stays.

**The page cache is off.** Turned on, OpenLiteSpeed's cache would keep every page, a signed-in
visitor's included, and could serve it to the next visitor. Your app opts a page in by sending the
`X-LiteSpeed-Cache-Control` header, for example `public, max-age=60`. Each app has its own cache,
and every deploy and rollback empties it.

Where it differs from Caddy and nginx:

- **A hostname the server doesn't serve** gets a 403 page, behind a placeholder certificate.
  OpenLiteSpeed can't close the connection or refuse the handshake as nginx does.
- **Deploys restart it:** OpenLiteSpeed reads an app's address only when it loads, so a deploy, a
  rollback and a certificate renewal each restart it gracefully. Requests carry on, but WebSockets
  open for more than five minutes are closed then; your app's clients should reconnect.
- **Limits are server-wide:** long requests get up to 300 seconds and uploads up to 2 GB, the same
  for every app on the server.
- **`name` and `www.name` share one virtual host** and one certificate. When the plan lists only
  one of them, the other gets a 403.
- **Size:** the image is about 1.1 GB, since every OpenLiteSpeed image carries PHP. Its container
  gets 128 MB of memory, which design counts.
- **Cloudflare's authenticated origin pulls:** a request without Cloudflare's client certificate
  fails its handshake instead of getting a 400. OpenLiteSpeed accepts only a client certificate
  that may sign certificates (`keyCertSign`), so the one OpsCrew makes for it carries that. One made
  earlier for Caddy or nginx doesn't: provision then stops before any change and says how to
  replace it.
- **Not in a Portainer stack or on a [preview](previews.md) server:** both keep Caddy.

## Coming from Vercel: `vercel.json`

When your app has routing rules in `vercel.json` (`redirects`, `rewrites`, `headers`, `cleanUrls`
and `trailingSlash`), `npx opscrew design` writes them into the app's additions file for the chosen
proxy, but only when the app has no additions file yet. On OpenLiteSpeed it writes none of them,
and lists them all as left out. Rules in `next.config.js` need nothing:
[Next.js](https://nextjs.org/) applies them itself.

- **[Vercel](https://vercel.com/)'s order is kept:** headers, then redirects (with `cleanUrls` and `trailingSlash` first),
  then rewrites. Redirects keep their status codes, and headers apply to the matching paths.
- **A rewrite to a path of the app applies the way Vercel applies it:** only when the app answers
  404 for the original path, because Vercel serves the app's own files first.
- **The file is yours.** Its header names `vercel.json` and its SHA-256. Edit it as you like. When
  `vercel.json` changes later, design says so and leaves the file alone.

Design lists every rule it left out, with the reason:

- rewrites to another site: the edge sends traffic only to the app;
- rules with `has` or `missing` conditions (on a cookie, a header or the query);
- the older `routes` property, and malformed entries;
- a header the edge already sends on every response, such as `Strict-Transport-Security`;
- patterns the proxy cannot express, such as more than nine groups on nginx;
- on nginx, a header rule whose paths overlap an earlier rule's, because nginx applies the headers
  of one `location` only.

**Only one fallback applies per request.** Vercel tries several rewrites in turn; the translation
gives each request at most one. With `cleanUrls` and a catch-all rewrite for a single-page app
together, an unknown path tries `<path>.html`, and then gets the app's own 404 instead of
`/index.html`. If your app relies on both, keep one of them, or adjust the additions file.

## Trusting OpsCrew's reverse proxy in your app

For apps deployed on servers behind OpsCrew's shared edge proxy (cloud VPS providers, your own
server, Portainer, or localhost — not managed cloud targets, serverless sites, or shared hosting),
the edge terminates TLS and forwards `X-Forwarded-Proto`, `X-Forwarded-Host`, and
`X-Forwarded-For` to your app container over the private Docker bridge network. Your app should
trust **only private/Docker proxy ranges** (`127.0.0.0/8`, `::1/128`, `10.0.0.0/8`,
`172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`) — **never wildcard `"*"`** or Express
`trust proxy: true`, which would allow external clients to spoof `X-Forwarded-For` or
`X-Forwarded-Proto` if the container were ever reached outside the edge proxy.

`npx opscrew design` checks for missing or wildcard trusted-proxy settings and `npx opscrew adapt`
applies safe private-range configuration automatically for these frameworks:

- **Express:** sets `app.set("trust proxy", ["loopback", "uniquelocal"]);` (replacing `true`,
  `app.enable("trust proxy")`, or `"*"`).
- **Laravel:** sets `$middleware->trustProxies(at: ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']);`
  in `bootstrap/app.php` (or `protected $proxies = [...]` in `app/Http/Middleware/TrustProxies.php`
  on Laravel 10), replacing simple wildcard `'*'` (and leaving complex custom calls for manual
  review so a wildcard is never hidden).
- **Django:** sets `SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")` in
  `settings.py` (or the detected settings module under `settings/`).
- **uvicorn / FastAPI:** sets
  `ENV FORWARDED_ALLOW_IPS="127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"`
  in OpsCrew's generated FastAPI/uvicorn Dockerfile and in user Dockerfiles (working uniformly for
  uvicorn CLI, `sh -c`, and gunicorn `UvicornWorker`, replacing wildcard `"*"`; CIDR support
  requires uvicorn 0.31.0 or newer, and OpsCrew pins `0.54.0`). With Buildpacks or Railpack when an
  app starts via Python directly (`python main.py`), `adapt` updates `uvicorn.run(...)` instead.
- **Ruby on Rails and Next.js:** Rails' `ActionDispatch::RemoteIp::TRUSTED_PROXIES` already trusts
  loopback and RFC 1918/ULA private ranges by default; Next.js reads forwarded headers directly, so
  neither requires an automatic edit.

## Environment password protection (HTTP Basic Auth)

You can opt in to HTTP Basic Auth per environment on all three reverse proxies (**Caddy**,
**nginx**, and **OpenLiteSpeed**), including preview environments and Portainer stacks:

```bash
npx opscrew env set staging --basic-auth reviewer
npx opscrew provision --env staging
```

In scripts, pipe the password over stdin (`--basic-auth-stdin`) instead of passing it as a flag.
OpsCrew generates a `$2b$` bcrypt hash locally on your computer and writes only the username and
optional `realm` to `security.basicAuth` in the environment's `plan.yaml`. Neither the plaintext
password nor the bcrypt hash enters git, logs, or audit entries — the `<username>:<bcrypt-hash>`
entry stays in OpsCrew's private local secrets and is uploaded as the deploy secret
`OPSCREW_BASIC_AUTH` (or set as the Portainer stack variable `OPSCREW_BASIC_AUTH`).

How each proxy enforces it:

- **Caddy:** imports a `0600` snippet at `/etc/caddy/tls/<app>/basic-auth.caddy` (written on the
  server from `OPSCREW_BASIC_AUTH`, or into Caddy's tmpfs on Portainer) containing a `basic_auth`
  directive with a named `not path` matcher that leaves `app.healthPath` (and
  `/.well-known/opscrew-version` on Portainer) open.
- **nginx:** writes a `0600` htpasswd file at `/srv/edge/tls/<app>/basic-auth.htpasswd` from
  `OPSCREW_BASIC_AUTH`, enables `auth_basic` and `auth_basic_user_file` at the `server` block level
  (so your `additions.nginx` locations inherit it too), and turns `auth_basic off` only for exact
  `location = <healthPath>` and certbot's `/.well-known/acme-challenge/`.
- **OpenLiteSpeed:** writes a `0600` htpasswd file at `/srv/edge/tls/<app>/basic-auth.htpasswd` from
  `OPSCREW_BASIC_AUTH`; OpenLiteSpeed's root `check()` copies it into container-only
  `/usr/local/lsws/conf/auth/<app>.htpasswd` (`0750`/`0640 root:nogroup`) so its `nobody` workers
  can read it without exposing it world-readable, binds a `realm` and `userDB` to `context /`, and
  adds an unauthenticated exact-match regex context for `app.healthPath`.

HTTP Basic Auth's health-check exemption matches only the exact `app.healthPath`. (By contrast, if
you use Cloudflare Access instead, its bypass application covers `app.healthPath` and every path
under that prefix — see [Previews](previews.md#password-or-cloudflare-access-protection).)

> **Webhooks and OAuth callbacks:** HTTP Basic Auth intercepts every unauthenticated request except
> the health check route, which breaks payment/GitHub webhooks, OAuth callbacks, and unauthenticated
> API or mobile clients. Keep it for preview, staging, or private environments, and remove it with
> `npx opscrew env set <env> --no-basic-auth` followed by `npx opscrew provision --env <env>` when
> automated callers need access.

## Streaming and MCP (`/mcp`) endpoints

Apps that expose a Server-Sent Events (SSE) stream or a remote **MCP Streamable HTTP** endpoint
(such as `/mcp`) work through OpsCrew's shared edge proxy with no manual proxy edits:

- **Unbuffered streaming:** Caddy natively flushes `Content-Type: text/event-stream` and responses
  with an unknown `Content-Length` immediately, and OpsCrew also sets `flush_interval -1` on Caddy
  `reverse_proxy` blocks (matching nginx's `proxy_buffering off;`) so streamed or chunked responses
  with other content types flush without buffering too. Note that Caddy's `flush_interval -1`
  disables cancelling the upstream request when a client disconnects early, so long-running
  handlers should enforce their own timeouts or watch for write errors.
- **Headers and TLS preserved:** The proxy forwards `Authorization`, `mcp-session-id`, `Host`,
  `X-Forwarded-Proto`, `CF-Visitor`, and the real client address (`CF-Connecting-IP` →
  `X-Forwarded-For` when behind Cloudflare), while keeping Cloudflare Authenticated Origin Pulls
  (origin mTLS) intact.
- **Health checks:** Point `app.healthPath` in `opscrew/plan.yaml` at a fast readiness endpoint
  (for example `/readyz`) so `kamal-proxy` and Docker health checks never block on a stream.
- **Process layout:** Mount streaming or `/mcp` endpoints on the app's main HTTP server behind
  `<app>-kamal-proxy` so remote clients connect over HTTPS (`https://<domain>/mcp`). If you run an
  optional companion process for local-only access, bind it strictly to loopback (`127.0.0.1`) and
  never publish its port on the public interface or cloud firewall.

### Troubleshooting streaming & MCP

| Symptom | Likely cause | Fix |
|---|---|---|
| Missing token returns an HTML page instead of `401` JSON | Cloudflare Bot Fight Mode or WAF challenged a non-browser client | On paid plans, add a Cloudflare WAF Custom Rule (`Skip`) for `URI Path equals /mcp` to skip Super Bot Fight Mode and managed challenges; on Free plans, turn Bot Fight Mode off (it cannot be skipped with WAF rules). See [Cloudflare streaming and MCP](cloudflare.md#streaming-and-mcp-mcp-endpoints). |
| Long tool call or idle SSE listener drops with **Cloudflare Error 524** after ~100 s | Origin sent no bytes before Cloudflare's default 100 s read timeout | Emit periodic SSE keepalive comments/pings from the app every 15–30 s. |
| App rejects HTTPS check or loses `mcp-session-id` | App does not trust private proxy ranges for `X-Forwarded-Proto` / `CF-Visitor` | Configure private-range trusted proxies (see [Trusting OpsCrew's reverse proxy](#trusting-opscrews-reverse-proxy-in-your-app)) and verify `Authorization` and `mcp-session-id` are allowed by the app's CORS/auth middleware. |

## Known limits

- **Portainer:** the stack's Caddy does not use your additions yet; provision warns when you have
  them.
- **[Apache](https://httpd.apache.org/) and [Traefik](https://traefik.io/)** are not offered.
