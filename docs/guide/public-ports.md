# Public ports outside the web edge

By default, OpsCrew keeps every port closed on your server except SSH and the web edge (ports 80
and 443 through Caddy, nginx, or OpenLiteSpeed). When an app needs to answer directly on other TCP
or UDP ports — such as a mail server (SMTP, IMAP, POP3, ManageSieve), a game server, or a
streaming/radio server — declare them in `app.publicPorts`.

## Declaring public ports

### In `opscrew/declared.yaml`

Add `app.publicPorts` in [`opscrew/declared.yaml`](declared-app.md):

```yaml
schemaVersion: 1
app:
  port: 8080
  healthPath: /healthz/live
  publicPorts:
    - port: 25
      protocol: tcp
      purpose: SMTP
    - port: 465
      protocol: tcp
      purpose: SMTP submission (implicit TLS)
    - port: 993
      protocol: tcp
      purpose: IMAP (implicit TLS)
```

For an app without a web process (such as a game server), combine `app.healthCheck` with
`app.publicPorts`:

```yaml
schemaVersion: 1
app:
  healthCheck:
    kind: process
  publicPorts:
    - port: 25565
      protocol: tcp
      purpose: Minecraft Java
    - port: 19132
      protocol: udp
      containerPort: 19133
      purpose: Minecraft Bedrock
```

Each entry accepts:

- `port` (required): public host port (`1`–`65535`).
- `protocol` (required): `"tcp"` or `"udp"`.
- `containerPort` (optional): container port to forward to when different from `port` (defaults to `port`).
- `purpose` (optional): short single-line plain-text label shown in plans, status, and verify output.

Up to 32 entries may be declared per app.

### In `opscrew/plan.yaml`

`opscrew design` carries `app.publicPorts` into `opscrew/plan.yaml` and automatically selects
`deploy.strategy: recreate`, because two copies of the app cannot bind the same host port at the
same time during a rolling deploy.

## What OpsCrew sets up

1. **Docker Compose (`compose.yaml`):** adds `ports:` bindings (`<port>:<containerPort>/<protocol>`)
   on the `app` service only (never on `release`, workers, or backing services).
2. **Cloud server firewalls:** adds `public_ports` inbound rules (`0.0.0.0/0` and `::/0`) to the
   app server's firewall across all [supported cloud server providers](index.md#where-your-app-runs).
   - On providers that use OpsCrew's server-side firewall (such as Kamatera and UpCloud), OpsCrew's
     `inet opscrew-firewall` nftables table admits each declared port on both `chain input` and
     Docker-DNAT `chain forward` while continuing to drop every other published port.
   - Extra database or worker servers never receive `app.publicPorts`.
   - When other apps share the server, their public ports are opened by the first app's plan (see
     [Apps that share a server](#apps-that-share-a-server)).
   - During a move between servers (`opscrew retarget`), both the new app server and the previous
     app server keep `public_ports` open until the old server is removed after cutover.
3. **Your own server (`target.provider: own`):** `opscrew provision` opens each declared port in
   `ufw` under the `opscrew-public-port` comment through a hash-approved host plan. It removes the
   rule when you remove the port, unless another app on the server uses that port. `opscrew destroy`
   closes the app's ports the same way. Your own rules are never touched.
4. **A native LinuxGSM game on a server OpsCrew created:** provision also opens the game's ports in
   the server's own firewall (`ufw`), under the comment `opscrew-game-port <app>`, and closes them
   when you remove the port or the game.
5. **Security checks (`opscrew secure` and plan policies):** permits the exact ports and protocols
   declared in `app.publicPorts` on the app server while continuing to block any undeclared port,
   wrong protocol, or public database/admin port.

## Visitors over IPv6

Your ports answer over IPv6 too, but by default the app sees an address of Docker's instead of the
visitor's. That's fine for most apps. Turn this on when your app decides by address, for example a
mail server that checks who connects, or a server that bans or limits addresses:

```yaml
app:
  publicPortsIpv6: true
```

Then run `npx opscrew provision` and deploy. The containers that publish ports, your companions'
included, join a Docker network of their own with IPv6 (`<app>-public`), and Docker passes an IPv6
visitor straight on to your app.

**Your app must listen on IPv6 for that**, usually by listening on `::` instead of `0.0.0.0`. If it
doesn't, visitors over IPv6 can't connect at all. After the health check each deploy looks whether
every published port listens over IPv6, and names the ones that don't. Fix those, or remove the
field.

It needs what the reverse proxy's network needs, and changes the same on the server: see
[Visitors over IPv6](reverse-proxy.md#visitors-over-ipv6). A native LinuxGSM game runs without
Docker and always sees the visitor's address, so it doesn't take the field, and neither does a
Docker Swarm, which publishes ports through its own networks.

## Apps that share a server

Several apps can run on one server, and two of them can't use the same port. OpsCrew keeps a small
note on the server for each app, which lists its ports. For a game, the note also lists the ports
only the server itself uses, such as RCON, so another game never takes them while the first one is
stopped. An app without a website has `web: false` in its note, so several of them can share a
server without a domain.

- **On a server of yours,** each app's provision opens and closes its own ports.
- **On a server OpsCrew created,** the cloud provider's firewall belongs to the first app. After you
  add, change or remove another app with public ports, go to the first app's folder and run
  `npx opscrew design`, then `npx opscrew provision`. Design writes the other apps' ports in its plan
  as `target.sharedPorts`; don't write them yourself. The web's own ports, 80 and 443, are open there
  from the start, also on a bot's or a game's server.

A website that joins an app with public ports is served with DNS only, because callers use the
server's own address. See
[A website beside a bot or a game](shared-server.md#a-website-beside-a-bot-or-a-game).

See [A second app on another app's server](shared-server.md#ports-other-than-the-webs), and for games
[Several games on one server](game-server-agent.md#several-games-on-one-server), where OpsCrew also
picks free ports for you.

## When listeners or players lose their connection

A radio's listeners stay connected for hours, and a game or a call loses what the kernel drops. Run
`npx opscrew advise` while people are connected: when the server drops packets, refuses connections or
sends much of its data again, it proposes the setting for it ([Tuning a server](tuning.md)).

## Safety rules and limits

OpsCrew refuses plans that declare:

- **Reserved ports (schema-level):** `22/tcp` (SSH), `80/tcp`, `443/tcp`, and `443/udp` (web edge).
- **Plan conflicts (schema-level):** the app server's WireGuard UDP port in `network.members`, or
  `gitea.ssh.port` when self-hosted Gitea SSH is enabled.
- **Server conflicts (host-facts check before firewall approval):** the SSH port the server
  actually listens on, another OpsCrew app's public ports on a shared server, WireGuard UDP ports
  of other OpsCrew networks (`wg-opscrew<k>`), installed monitoring/add-on ports (Beszel
  `45876/tcp` and `8090/tcp`, Grafana Alloy `12345/tcp`, Portainer `9443/tcp`, tunnel `18080/tcp`),
  or any other container or host listener already bound on that port/protocol.
- **Duplicate bindings:** the same `port` + `protocol` listed twice.
- **Rolling deploys:** `deploy.strategy: rolling` (must use `recreate`).
- **Unsupported targets:** managed cloud platforms, serverless hosting (Cloudflare Workers/Pages,
  GitHub Pages), shared hosting panels, Portainer targets, localhost, home hosting (`target.home`),
  `target.access` other than `"public"`, `app.servers`, `scaling`, or `environment.previews`.

## Web proxy warning (`dns.proxied: true`)

Web proxies such as Cloudflare, Bunny, Fastly, and Gcore only forward HTTP/HTTPS on ports 80 and
443. If your plan has both `dns.proxied: true` and `app.publicPorts`, `opscrew provision`,
`opscrew status`, and `opscrew verify` warn you that clients for your extra ports must connect to
the server's direct IP address or a DNS-only (`proxied: false`) hostname.

Publishing a DNS-only hostname (for example `mail.example.com` or `play.example.com`) puts your
server's origin IP address in public DNS, which the proxy otherwise hides. Ports 80 and 443 still
remain restricted to your proxy's edge addresses (`httpAllowedFrom: "edge"`), so this is a known
trade-off when serving both proxied web traffic and direct TCP/UDP ports on the same server.

## Mail server checklist

Whenever `app.publicPorts` includes a mail port (`25`, `110`, `143`, `465`, `587`, `993`, `995`, or
`4190`), OpsCrew reminds you during `provision`, `status`, and `verify` to:

1. **Set reverse DNS (PTR)** for your server's public IPv4 (and IPv6, if used) in your server
   provider's control panel so it matches your mail server's hostname.
2. **Confirm outbound TCP port 25 is open** on your server provider account (many cloud providers
   block outbound port 25 on new accounts until you request an unlock).
3. **Publish MX, SPF, DKIM, and DMARC** DNS records for your mail domain. On Cloudflare,
   [`opscrew mail dns`](app-mail.md#setting-dkim-and-dmarc) sets the DKIM record and the DMARC policy.

During `opscrew verify`, TCP reachability is probed for each declared TCP port. Because many home
and office ISPs block outbound TCP port 25, a port 25 timeout from your computer is reported as a
warning rather than failing verification.
