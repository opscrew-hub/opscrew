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

The header with OpenLiteSpeed: each `context` sends its requests on to the app with `type proxy` and
`handler <app>-kamal-proxy`. A redirect [doesn't work there](#openlitespeed), so let your app send it:

```text
context /docs/ {
  type                    proxy
  handler                 <app>-kamal-proxy
  extraHeaders            <<<END_extraHeaders
Header set Cache-Control "public, max-age=3600"
  END_extraHeaders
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

When an edit of `additions.nginx` adds or removes `proxy_set_header X-Real-IP`, run
`npx opscrew provision` before you push. OpsCrew leaves its own line out when yours is there, so that
nginx sends the header once. A deploy without that provision stops before it uploads anything.

### What additions may contain

| Proxy | Allowed |
|---|---|
| nginx | `location`, `if`, `add_header`, `proxy_set_header` (at server level), `proxy_hide_header`, `proxy_redirect`, `proxy_pass` (to the app only), `proxy_intercept_errors`, the `proxy_*_timeout` settings, `proxy_buffering`, `proxy_request_buffering`, `error_page`, `return`, `rewrite`, `break`, `internal`, `limit_req` (with a zone named `opscrew_…`), `limit_req_status`, `allow`, `deny`, `client_max_body_size`, `expires`, `etag`, `charset` and the `gzip` settings |
| Caddy | `header`, `request_header`, `redir`, `rewrite`, `uri`, `respond`, `error`, `abort`, `handle`, `handle_path`, `route`, `handle_response`, `encode`, `basic_auth`, `request_body`, `reverse_proxy` (to the app only), `copy_response`, `copy_response_headers`, and `@name` matchers on path, header, method, query, host, client address and protocol |
| OpenLiteSpeed | `context` blocks with `type proxy` and `handler <app>-kamal-proxy`, and in them `extraHeaders` (`Header`, `RequestHeader`), `accessControl` (`allow`, `deny`), `addDefaultCharset`, `enableExpires`, `expiresDefault` and `expiresByType` |

Anything else is refused as "not supported in additions yet". Tell OpsCrew if you need a directive
that is missing.

### Rules on the visitor's address

On Caddy, which matcher holds the visitor's address depends on what is in front of your site:

- **Cloudflare's proxy, [Fastly](fastly.md) or a Cloudflare Tunnel:** use `client_ip`.
- **Nothing** (a DNS-only record, for example)**:** use `remote_ip`, and `{remote_host}` instead of
  `{client_ip}`. The server may trust Cloudflare for its other apps, and anyone can send your site a
  request from Cloudflare's addresses with a Worker, naming any address they like. `client_ip` would
  believe it.
- **[Bunny.net](bunny.md) or [Gcore](gcore.md):** neither holds it. Both see the provider's server,
  which many visitors share, so set rules on addresses at the provider.

On nginx, `allow` and `deny` see the visitor's address, except behind Bunny.net and Gcore, where they
see the provider's server too. `limit_req` with your app's zone counts each visitor everywhere.

## OpenLiteSpeed

OpenLiteSpeed runs from LiteSpeed's official image, `litespeedtech/openlitespeed`, pinned by its
digest. Its admin console is off, and nothing names it: no `Server` header (only an answer that came
through the relay below may have one, `nginx`), and OpsCrew's own error pages. Before every reload OpsCrew checks that each certificate the configuration names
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
  gets 128 MB of memory, and the relay below 64 MB; design counts both.
- **WebSockets go through a relay,** a small nginx beside it (the edge's container
  `openlitespeed-relay`, without a published port). OpenLiteSpeed passes everything on a WebSocket's
  connection straight on, whether or not your app accepted the WebSocket. The relay ends the
  connection when it didn't, so Basic Auth and the `accessControl` of your own contexts hold for
  every request. About 2,000 WebSockets can be open at once on the server, all its apps together.
- **No `rewrite` in your own contexts:** OpenLiteSpeed skips a context's rewrite rules when the
  context sends its requests on to an app, as all of yours do, so OpsCrew refuses the block. If an
  app already deployed has one, the next `npx opscrew provision` names the line and changes nothing:
  remove the block and run it again. To refuse addresses use `accessControl`, and do everything else
  in your app, or use Caddy or nginx.
- **Cloudflare's authenticated origin pulls:** a request without Cloudflare's client certificate
  fails its handshake instead of getting a 400. OpenLiteSpeed accepts only a client certificate
  that may sign certificates (`keyCertSign`), so the one OpsCrew makes for it carries that. One made
  earlier for Caddy or nginx doesn't: provision then stops before any change and says how to
  replace it.
- **The headers about the visitor:** it doesn't send `X-Real-IP`. With several
  [web copies](scaling.md), your app also gets such headers as the visitor sent them, so
  read `X-Forwarded-For` from its end: the last address is the proxy's own, the one before it the
  visitor's. Behind a Cloudflare Tunnel `X-Forwarded-Proto` says `http`, except on a WebSocket.
- **`X-Real-IP` behind Cloudflare or a tunnel:** your app gets Cloudflare's address for the visitor
  whether or not the visitor sends this header. Browsers never do. When it comes after Cloudflare's
  `CF-Connecting-IP`:
  - a WebSocket gets a 403 if it names another address, because your own rules would see that one;
  - another request goes through, with an encoded slash (`%2F`) in the path as `/`;
  - when it is empty, your app gets the address of Cloudflare's server.

  Where only Cloudflare or the tunnel reaches your server, a request with this header also gets a 403
  when the header holds something that isn't an address, or when the request comes from an address
  OpenLiteSpeed doesn't know as Cloudflare's, such as [one of Docker's](#visitors-over-ipv6). With
  `security.httpAllowedFrom: any`, and for a [second app](shared-server.md) on a server OpsCrew
  created for another one, your app then gets the address the request came from instead.
- **`CF-Connecting-IP`, when visitors can also reach the server directly** (the same two cases): your
  app gets this header from them too, with whatever they wrote in it. Read the visitor's address from
  `X-Forwarded-For`.
- **A Cloudflare Worker that calls a site Cloudflare doesn't proxy** (for a webhook, say):
  OpenLiteSpeed reads the visitor's address from such a request's headers, where a Worker can write
  any address. Your app gets the address the request came from instead. With several
  [web copies](scaling.md), such requests go to the first copy only. A site with your own
  additions refuses such a request with a 403, except at your app's health path, because your rules
  would see the address the Worker named and OpenLiteSpeed has no way to show them the other one. If
  a Worker has to call your app, leave the additions out, put the site behind Cloudflare's proxy, or
  use Caddy or nginx. An `app.healthPath` with a query string (`/up?full=1`) isn't exempt, so use
  one without: OpsCrew's own check from Cloudflare would get the 403 too.
- **Behind [Fastly](fastly.md)** `X-Forwarded-For` holds Fastly's address, because OpenLiteSpeed
  doesn't know Fastly's header. Read the visitor's from `Fastly-Client-IP`.
- **Behind [Bunny.net](bunny.md) and [Gcore](gcore.md)** the last two addresses in
  `X-Forwarded-For` are the provider's and the proxy's. The visitor's is in `X-Real-IP` behind
  Bunny.net, and third from the end of `X-Forwarded-For` behind Gcore.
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
`X-Forwarded-For` to your app container over the private Docker bridge network.
`X-Real-IP` (which OpenLiteSpeed doesn't send) holds the visitor's address, also behind a Cloudflare
Tunnel. `X-Forwarded-For` holds it too, with the proxy's own private address after it, which a
framework that trusts the private ranges below skips. Other such headers are removed, except your
edge provider's own: `CF-Connecting-IP` behind Cloudflare. With `security.httpAllowedFrom: any`, and
for a [second app](shared-server.md) on a server OpsCrew created for another one, your app on Caddy
and nginx gets that one only on requests from Cloudflare's addresses. It is missing there where
Cloudflare reaches the server over IPv6 [from an address of Docker's](#visitors-over-ipv6), which
`X-Forwarded-For` then holds too. OpenLiteSpeed passes it on from everyone, so read
`X-Forwarded-For` there.
`X-Forwarded-Host` and `X-Forwarded-Proto` hold the site's hostname and `https`; `X-Forwarded-Scheme`, `X-Forwarded-Ssl` and `X-Forwarded-Port` are removed,
except behind a reverse proxy of your own. [OpenLiteSpeed](#openlitespeed) has limits
here, and so has a server [behind a tunnel](#known-limits) whose Docker has address pools of its own. Your app should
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

### Behind a reverse proxy of your own

In a [Portainer stack](portainer-target.md#how-visitors-reach-your-app) behind your own proxy,
OpsCrew's Caddy takes the visitor's address from `X-Forwarded-For`: the last address there that
isn't a private one. An `X-Real-IP` that reaches it is never used, since your proxy may have passed
on what a visitor wrote.

So your proxy has to add the visitor's address to the end of `X-Forwarded-For`, as nginx does with
`$proxy_add_x_forwarded_for` and Caddy and Traefik do by themselves. If Cloudflare is in front of
your proxy, that address is Cloudflare's until you tell your proxy to trust it. List all of
[Cloudflare's ranges](https://www.cloudflare.com/ips/) where these examples show one.

nginx:

```nginx
set_real_ip_from 173.245.48.0/20;
real_ip_header CF-Connecting-IP;
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Caddy:

```caddyfile
{
	servers {
		trusted_proxies static 173.245.48.0/20
		client_ip_headers CF-Connecting-IP
	}
}
shop.example.com {
	reverse_proxy 127.0.0.1:8080 {
		header_up X-Forwarded-For {client_ip}
	}
}
```

What your app sees otherwise:

- **your proxy sends no `X-Forwarded-For`:** your proxy's own address for everyone;
- **your proxy doesn't know the service in front of it:** that service's address, for example
  Cloudflare's;
- **a visitor from your home network:** your proxy's address, because every address on the way is a
  private one.

## Visitors over IPv6

On your own server or one OpsCrew created, the reverse proxy is also on a Docker network of its own
with IPv6 (`opscrew-edge-public`), so your app sees the visitor's own address over IPv6 too. The
same goes for Gitea's SSH port and the storage server's proxy. An app's
[public ports](public-ports.md#visitors-over-ipv6) get such a network (`<app>-public`) only when you
ask for it. Your app's other containers keep IPv4 only. A site behind a Cloudflare Tunnel needs none
of this.

**What changes on the server.** With its first network with IPv6, Docker turns on IPv6 forwarding for
the whole server and sets the policy of ip6tables' `FORWARD` chain to `DROP`, so the server forwards
IPv6 traffic only for Docker. If you use `ufw`, its rules no longer apply over IPv6 to the ports
Docker publishes on that network, as they never do over IPv4; the deploy says so once.

- **On your own server** (also one OpsCrew sets up with a plan of its own on it, on netcup
  for example) you approve this first: `npx opscrew provision` shows it as a step of the
  server's plan. Until then deploys change nothing there. Forwarding that is already on needs no
  approval. You approve or decline that plan as a whole: if you decline it, its other steps don't
  run either.
- **On a server OpsCrew created** the next deploy does it, and `npx opscrew provision` says so.
- **Gitea's and the storage server's plans** say it in their own steps.

The deploy sets it up, without stopping other apps, when:

- **the server has an IPv6 route to the internet**;
- **Docker can make such a network** (Docker 27 and newer do by themselves);
- **with nginx, every app on the server listens over IPv6.** An app last deployed by an older
  OpsCrew doesn't yet: update OpsCrew in every app on the server, deploy each, and enable Gitea or
  Headscale again if you use them. Deploy none of them with the older version afterwards: visitors
  over IPv6 couldn't reach that app until its next deploy with the new one.

Otherwise the site still works over IPv6, but your app sees an address of Docker's instead of the
visitor's, and the deploy's log says why when there is something to do. So a limit per visitor
address counts everyone over IPv6 together there.

**A server whose kernel gets its IPv6 route from router advertisements** stays without it: a Docker
network with IPv6 turns on IPv6 forwarding, and Linux then drops such a route unless the
network interface accepts advertisements anyway. OpsCrew never changes that. To change it yourself,
with `eth0` replaced by the interface the deploy's log names, run this on the server and deploy again:

```bash
echo 'net.ipv6.conf.eth0.accept_ra = 2' | sudo tee /etc/sysctl.d/60-accept-ra.conf
sudo sysctl -p /etc/sysctl.d/60-accept-ra.conf
```

Keep a way in over IPv4 while you try it.

On a Portainer, see [How visitors reach your app](portainer-target.md#how-visitors-reach-your-app).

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

HTTP Basic Auth's health-check exemption matches only the exact `app.healthPath`. No proxy can
match one with a query string, so OpsCrew refuses such a plan while Basic Auth is on. (By contrast, if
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
- **Behind a Cloudflare Tunnel on your own server**, when its Docker has address pools of its own
  (`default-address-pools`), the visitor's address isn't in `X-Forwarded-For` and `X-Real-IP`.
- **[Apache](https://httpd.apache.org/) and [Traefik](https://traefik.io/)** are not offered.
