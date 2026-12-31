# ADR 0047: The client's address, from the edge to the app

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

An app behind OpsCrew's edge needs the visitor's address for logs, limits and sessions. It passes
through an edge provider or a tunnel, the edge proxy (Caddy, nginx or OpenLiteSpeed) and kamal-proxy,
and each of them can add, keep or replace a header. Docker's own networks also matter: on a network
without IPv6, a visitor over IPv6 arrives from an address of Docker's.

## Decision

1. **The edge decides the address, once.**
   - The app gets it in `X-Real-IP` and in `X-Forwarded-For`. Other headers of the kind are removed,
     except the edge provider's own.
   - The edge reads a provider's header only on requests from that provider: from its ranges, after
     its origin token, or from a tunnel's connector.
   - The app keeps `CF-Connecting-IP` from any address where only Cloudflare reaches the server, since
     its requests over IPv6 can come from an address of Docker's. Elsewhere Caddy and nginx pass it on
     only from Cloudflare's ranges. Elsewhere includes a second app on a server OpsCrew created
     (`target.shares`), whose firewall is the first app's. OpenLiteSpeed's `RequestHeader` has no
     condition, so there the app gets it from everyone.
   - On a site with no provider in front it is the connection's, though the edge may trust a
     provider's ranges for the server's other sites: a Cloudflare Worker's request comes from those
     ranges with the header its author wrote. Caddy sends `{remote_host}` there. nginx trusts ranges
     per site.
   - Behind the user's own proxy (Portainer's `proxy` mode) it is worked out from `X-Forwarded-For`,
     which every such proxy extends. Its `X-Real-IP` is not used, since a proxy may pass it on.
   - Where a provider's service is OpsCrew's own (Fastly), the service sets its header on every
     request.
2. **OpenLiteSpeed sends `X-Forwarded-For` only, and reads Cloudflare's header only.**
   - It takes the last of `CF-Connecting-IP` and `X-Real-IP`, and has no setting to name one. A
     request where `X-Real-IP` won goes through OpenLiteSpeed's own loopback listener once more,
     without that header. Where that header holds no address, OpenLiteSpeed keeps the connection's
     (Cloudflare's). A site only Cloudflare or a tunnel reaches refuses that with a 403, but for an
     empty header, which a rule can't tell from none. It also refuses an `X-Real-IP` in a request from
     an address outside Cloudflare's ranges.
   - A WebSocket's headers can't be changed there before the user's own rules see its address, so
     that one case gets a 403.
   - WebSockets reach the app through the site's last rewrite rule. OpenLiteSpeed opens a `websocket`
     context's WebSockets before it looks at any rule, so the site's own checks would not apply.
   - That rule sends them to a relay, a small nginx in the edge (`openlitespeed-relay`), not to
     kamal-proxy. OpenLiteSpeed copies bytes both ways without waiting for the app's 101, so after an
     ordinary answer the visitor could send further requests with any header, past Basic Auth and
     every rule. nginx answers one request per connection (`keepalive_timeout 0`) and copies bytes
     only after a 101. Its 4,096 connections hold about 2,000 WebSockets, and their buffers (two of
     8 KB each) fit in its 64 MB.
   - The relay sets the address headers itself. OpenLiteSpeed writes the address, the scheme, the
     app and the provider's header to keep into the path of the request it sends, whose line is all
     its own. The end of `X-Forwarded-For` isn't used: OpenLiteSpeed 1.9.4 can join its line to the
     visitor's last header when that one ends without a carriage return.
   - On a site with no provider in front, a request from Cloudflare's addresses with that header is
     somebody's Worker, and OpenLiteSpeed's proxy can only send the address it read. The site sends
     such a request through the relay too, with the address it came from. The user's own contexts are
     skipped on that way and would see the other address, so a site with additions refuses it, except
     at the health path, which OpsCrew's own uptime Worker asks for. With several web copies these
     requests go to the first one.
   - Trusted ranges are set only for a provider that uses `CF-Connecting-IP`. Behind Fastly the app
     reads `Fastly-Client-IP`.
3. **The edge is also on a Docker network with IPv6** (`opscrew-edge-public`), where the server has an
   IPv6 route, Docker can make one, and the server would not lose its own route or address by it.
   OpsCrew never changes `accept_ra`. The same holds for Gitea's SSH port and the storage edge.
4. **An app's public ports get such a network only with `app.publicPortsIpv6`.** Docker then hands
   IPv6 connections straight to the container, so an app that listens on IPv4 only would stop
   answering them. The deploy names the ports that don't listen over IPv6.
5. **IPv6 forwarding on a server OpsCrew didn't create needs an approved host plan.** Docker turns it on for
   the whole host and sets ip6tables' `FORWARD` policy to `DROP`. The `ipv6-forwarding` step says so
   and only writes `/var/lib/opscrew-ipv6`; a deploy makes the network once that file is there or
   forwarding is already on. On a server OpsCrew created the deploy does it, and provision says so.
   The deploy's script tells the two apart on the server, by a file only the cloud-init of a created
   server writes (`/usr/local/sbin/opscrew-install-docker`), so both get the same workflow. A server
   without that file counts as the user's own.

## Alternatives

- **OpenLiteSpeed's other modes** (`useIpInProxyHeader` 3 and 4) take the first entry of
  `X-Forwarded-For` or trust every peer.
- **Refusing every request with `X-Real-IP`** would refuse ordinary clients that send it.
- **Refusing every Worker on a site with no provider in front** would break honest ones, such as a
  webhook's: Cloudflare sets `CF-Connecting-IP` on every request a Worker makes.
- **`Connection: close` on a WebSocket,** so that kamal-proxy itself ends the connection after an
  ordinary answer: OpenLiteSpeed copies the visitor's headers as they came, and its header
  operations run only for its HTTP proxy, never for a WebSocket.
- **WebSockets off on OpenLiteSpeed** would take a working feature from apps that use it.
- **A rule at Cloudflare** to drop the header uses up a limited number of rules per zone.
- **IPv6 for public ports by default** would cut IPv6 visitors off from apps that listen on IPv4.

## Consequences

- An app without the new field and without a website keeps its rendered files.
- Users approve one host plan on their own servers, and one infrastructure plan with Fastly.
- A server that gets its IPv6 route from router advertisements keeps the old behaviour, and the
  deploy says why.
