# ADR 0038: One package per DNS and edge provider, behind a versioned contract

**Status**: Accepted (2026-11-26, feature 036; approved by the core's lead in issue #29).

## Context

Until feature 036, Cloudflare was OpsCrew's only DNS and edge proxy provider. Its facts — its
credential variables, token rules, real-visitor-IP header (`CF-Connecting-IP`), origin-protection
model (compact CIDR firewall + Origin CA + per-hostname Authenticated Origin Pulls), Terraform
provider, and wording — were written directly into `@opscrew/plan-schema`,
`@opscrew/iac-templates`, `@opscrew/secops`, and `@opscrew/agents`.

Feature 036 adds three more edge providers: **Bunny.net** (DNS + edge), **Gcore** (DNS + edge),
and **Fastly** (edge only, in front of DNS hosted elsewhere). Following 026's rule (a contract
when the second implementation arrives, mirroring ADR 0029 for cloud server providers), we
introduce the edge and DNS provider contract with Cloudflare moved behind it first, designed with
all four providers in view so the contract is never shaped by one.

## Decision

- **D1: one package per DNS/edge provider exporting one definition.** The definition is
  `EdgeProviderDefinition` in `@opscrew/contracts` (`edge-provider.ts`),
  `EDGE_PROVIDER_CONTRACT_VERSION = 1`. Fields are added with their first reader:
  - PR 1 carries its identity (`id`, `displayName`), origin protection and real-IP capabilities
    (`originAuth`, `originIpFiltering`, `realIpHeader`), DNS record resource type
    (`terraform.dnsRecordResourceType`), and SecOps texts (`texts.secops.*`);
  - PRs 2–4 add credentials, connectors, Terraform provider/module metadata, DNS provider listing
    (`DNS_PROVIDERS`, `dnsProvider`, `EDGE_CREDENTIALS`), and interview/design/runbook texts as
    each reader lands.
- **D2: only plain data, regular expressions, and functions cross the contract.** Matching ADR
  0029 D2, no zod schema or class instance crosses the boundary, and a provider package imports
  only `@opscrew/contracts` and `@opscrew/core` (plus its own connector package when wired).
- **D3: one registry, `@opscrew/edge-providers`, is the single place consumers read edge facts
  from.** It lists the built-in definitions in order (`EDGE_PROVIDERS`), validates each definition
  at load (`validateEdgeProvider`), exports `edgeProvider(id)`, and runs a conformance test over
  every built-in provider. No other code branches on an edge provider's id for generic DNS/edge
  behaviour.
- **D4: package layout mirrors `packages/providers/*`.**
  - `packages/edge-providers/<id>` as `@opscrew/edge-provider-<id>` (starting with
    `@opscrew/edge-provider-cloudflare`, followed by `bunny`, `gcore`, and `fastly`).
  - `packages/edge-providers/registry` as `@opscrew/edge-providers`.
  - `@opscrew/edge-provider-cloudflare` wraps `@opscrew/connector-cloudflare`. Cloudflare-only
    features (Tunnel, Access, Workers hosting, R2, Workers uptime check, Registrar, Previews
    wildcard, and Cloudflare account move) stay Cloudflare-specific and are clearly stated in
    design.
- **D5: DNS host and edge proxy are separate in `opscrew/plan.yaml`, with one way to say each
  thing.**
  - `dns.provider` names the DNS host (`"cloudflare" | "none"` in PR 1; later `"cloudflare" |
    "bunny" | "gcore" | "none"`).
  - `dns.edge` (added with the first non-Cloudflare edge provider) is optional
    `"bunny" | "gcore" | "fastly"` with no `"cloudflare"` value: when absent and `proxied: true`,
    the edge is the DNS host's own proxy (keeping every existing Cloudflare plan unchanged).
    `dns.edge` without `proxied: true` is refused, and `dns.edge: "fastly"` with
    `dns.provider: "none"` is refused.
  - `security.httpAllowedFrom` is `"any" | "edge"` (renamed from `"cloudflare"`, with no alias
    pre-1.0; plans naming `"cloudflare"` are refused with a one-line fix: `set
    security.httpAllowedFrom to "edge"`). Rendered infrastructure and proxy output stays
    byte-for-byte identical for Cloudflare users.
- **D6: origin protection and secret hygiene.**
  - `originAuth`: `"cloudflare-aop" | "mtls-client-cert" | "shared-header"`.
  - `originIpFiltering`: `"compact-cidrs" | "dynamic-ips"`.
  - Secrets used to authenticate edge-to-origin traffic (origin mTLS private keys, shared origin
    header tokens) **never** land in Terraform/OpenTofu state or the repository. Where a
    provider's Terraform resource would persist a secret header or client key in state (Bunny's
    `bunnynet_pullzone_edgerule`, Gcore's `gcore_cdn_resource.options.static_request_headers`,
    Fastly's `fastly_service_vcl.backend.ssl_client_key`), OpsCrew sets that secret through a
    typed connector call after apply, approved by its plan hash like every other change.
  - Shared origin-header tokens are rotatable via `opscrew rotate` (edge updated first while the
    server's reverse proxy accepts both old and new values, then narrowed to the new value).
  - On `shared-header` edges, the server's reverse proxy (Caddy, nginx, OpenLiteSpeed) rejects
    requests missing the exact header before `kamal-proxy` and before trusting `realIpHeader`.
    Because `dynamic-ips` leaves cloud firewall ports 80/443 open, the header is the gate; the
    guide states this plainly beside Cloudflare's and Fastly's mTLS + CIDR firewall.

## Consequences

- PR 1 moves Cloudflare behind `@opscrew/edge-provider-cloudflare` and `@opscrew/edge-providers`
  and renames `security.httpAllowedFrom` to `"edge"`, while keeping every rendered file for
  Cloudflare users byte-for-byte identical.
- Adding Bunny.net, Gcore, and Fastly becomes one package per provider, one line in the registry,
  plan-schema enum additions, and provider-specific docs, with conformance tests guarding every
  invariant at load time.

## Addendum: a WordPress site's probe rule (feature 083, T8313, 2026-12-17)

- **Why:** the probe rule's paths include `/wp-admin` and `/wp-login.php`, so behind it a WordPress site could not sign in.
- **The new input:** `EdgeRootInput` gains the optional `wordpress?: boolean`, as does the managed `renderHcl` input. When it is true, an edge's module drops those two paths from its rule and still blocks `/.env`, `/.git`, `/xmlrpc.php` (at any depth, for Bedrock's `/wp/xmlrpc.php`) and `/phpmyadmin`. (T8315's addendum below lets a site leave `xmlrpc.php` open.)
- **Unchanged for other apps:** the field is absent for every other app, so their rendered output is unchanged.
- **Where the fact comes from:** the analysis (`opscrew/architecture.json`, `facts.frameworks`), not the plan.

## Addendum: `xmlrpc.php` and the managed probe rule's switch (feature 083, T8315, 2026-12-17)

- **`EdgeRootInput.wordpressXmlrpc?: boolean`:** read only with `wordpress`. When true, an edge's module also leaves `xmlrpc.php` open, at any depth, and still blocks `/.env`, `/.git` and `/phpmyadmin`. Absent or false, the root renders as before.
- **The managed inputs:**
  - `renderHcl` takes `wordpressXmlrpc?` and `wafCustomRules?`; `designTarget` and `applyOverrides` take `wafCustomRules?`. Absent means true.
  - `wafCustomRules: false` turns CloudFront's probe function off like every other edge's rule. Behind a load balancer, the function and its association go and the estimate counts no Function calls; on `ec2-compose`, the function stays for the origin header and blocks nothing.

## Addendum: probes only at the start of the path (#629, 2026-12-26)

- **`EdgeRootInput.probeRule?: "root"`**, and the same on the managed `renderHcl` input: the plan's `security.probeRule`. An edge's module then blocks its probe paths only at the start of the request's path, and anywhere in a path that a server may read as one at the start (a second slash, a dot segment, something encoded twice). Whether Bunny.net's rules see the path as it was sent isn't documented. Absent, the root renders as before; it never comes with `wordpress`.
- **Bunny.net and CloudFront** read it. Fastly's and Gcore's rules match only there already, so they ignore it.

## Addendum: an edge in front of OpsCrew Managed DNS (#599, 2026-12-25)

`dns.provider: "dnssrv"` with `dns.edge` was refused, because the domain's records could only be A
and AAAA at the server. OpsCrew writes those records after the infrastructure apply, through a
records plan of their own, so an edge there isn't paired inside the Terraform root as D5's split
DNS is.

### What the official documentation says

| | Bunny.net | Gcore | Fastly |
|---|---|---|---|
| Name below the apex | CNAME to `<name>.b-cdn.net` | CNAME to the account's `cl-….gcdn.co` | CNAME to the TLS configuration's hostname |
| Zone apex | ALIAS/ANAME: [no stable anycast IP exists for A records](https://bunny.net/docs/cdn/custom-hostname) | ALIAS: [the resource needs a CNAME](https://docs.gcore.com/cdn/ssl-certificates/configure-lets-encrypt-certificate), and no apex addresses are published | [Anycast A and AAAA](https://www.fastly.com/documentation/guides/full-site-delivery/domains-and-origins/using-fastly-with-apex-domains/), which Fastly prefers to ALIAS |
| Visitors' certificate | [Only once the name points at Bunny](https://bunny.net/docs/cdn/ssl-setup), and only when asked again | [By HTTP-01, only once the CNAME is there](https://docs.gcore.com/cdn/ssl-certificates/configure-lets-encrypt-certificate); up to 30 minutes for a new resource, and [given up after five failed attempts](https://docs.gcore.com/cdn/troubleshooting/an-ssl-certificate-isn-t-working-how-to-solve-to-issue) | [By DNS, before or while the traffic moves](https://www.fastly.com/documentation/guides/getting-started/domains/securing-domains/setting-up-tls-with-certificates-fastly-manages/), proved by a CNAME at `_acme-challenge.<name>` that must stay for the renewals |
| Issuer a CAA must allow | `letsencrypt.org` | `letsencrypt.org` | `certainly.com` |

The BunnyWay Terraform provider asks for the certificate inside the apply (`tls_enabled`). For a
name that doesn't point at Bunny yet a create fails and removes the hostname, while an update that
fails leaves it as it was. So the first apply creates the hostname without a certificate, and a
second one turns it on.

### Decisions

- **Records:** below the apex a CNAME, at the apex A and AAAA when the edge publishes anycast
  addresses, else ALIAS. Without the edge's hostname in the outputs OpsCrew stops; it never writes
  the server's address for a name behind an edge. Each name changes in one call, and the records
  plan shows the old and the new side.
- **What stands in the way of a CNAME:** any record a write doesn't replace, the user's own TXT or MX
  included. The preflight lists the name's records and stops on them before the edge exists.
- **Validation records are written first,** before any name moves. The service refuses one while
  another project holds a name below it, since it also proves the wildcard; no list shows that
  beforehand. The names then stay as they were, and the next provision goes on with the records.
- **ALIAS resolves at the DNS service's own servers,** so an edge that locates visitors by DNS may
  serve them all from near those servers. The plan and the guide say so, with the way around it: a
  subdomain such as `www.`.
- **Order of a provision:**
  1. Everything that can stop it is checked first: the service takes CNAME and ALIAS, the zone is
     delegated where a certificate needs it, no foreign record holds a name, the server's
     certificate token is there.
  2. The infrastructure plan creates the edge, for Bunny without the visitors' certificate.
     When it deletes an edge, a records plan first points the names at the server, after this
     plan's approval and before its apply: refused, nothing changes, and no name is ever left at an
     edge that is gone. `destroy` removes the names first for the same reason. Between that change
     and the deploy the server still answers only the old edge, and both approvals say so; a stop
     in between is recorded on this computer, and every later stop repeats it until a run finishes.
     Names of an earlier domain are deleted first too. This computer's record of the last apply says
     which; without it, the edge's address in the state's outputs does, and only names that point at
     that address are deleted.
     Names that an edit of the plan takes off the edge (another domain, none, no `www.`, or DNS
     elsewhere with the edge gone) are read from this computer's record of the last apply and
     deleted at the same point, by a removal plan that asks for the app's name.
  3. The records plan points the names, and writes Fastly's validation records. Its approval says
     how long HTTPS may fail, with Fastly too: its certificate comes some minutes after the
     validation records. Waiting for it before the names move would not help: the server takes only
     Fastly's traffic by then, so the app is unreachable either way until the deploy.
  4. The server's own certificate comes by DNS-01, through a host plan (Gcore needs none: see below).
     The server itself says whether it renews one; this computer's record counts only while the
     server can't be asked. A plan that makes a new server needs the token before its approval.
  5. For Bunny, OpsCrew waits up to 10 minutes for the names, after the TTL of the records it
     replaced, then asks for a second infrastructure plan that turns the certificate on. That plan
     may only create or update the edge's own resources: anything else waits for the next run's
     first plan, with all its checks. A run that stops before it continues there next time.
- **The server's own certificate:** HTTP-01 can't pass an edge that answers the challenge itself,
  so for an edge that checks it (Bunny) the server gets it by DNS-01 with an ACME token scoped to
  `_acme-challenge.<domain>`. With `dns.www` it also covers `*.<domain>`, proved at the same name.
  Fastly's edge uses OpsCrew's own CA and mTLS (D6), so nothing there needs that name, which holds
  Fastly's CNAME. Fastly with `httpAllowedFrom: "any"` has no such certificate and is refused.
- **CAA:** none beside a CNAME (DNS allows nothing there), and still none at the apex.

### The contract

- **`EdgeRootInput.certificateLater?: readonly string[]`:** given only when the domain's records are
  written outside the root. The hostnames the edge must not ask a certificate for yet; empty when
  there are none. Its presence also tells an edge that no DNS module of the root follows it: Fastly
  leaves out the resource that waits for the validation, Gcore reads its CNAME target.
- **`EdgeProviderTerraformRoot.certificateNeedsDns?: boolean`:** the edge's apply asks for a
  certificate only for names that already point at it (Bunny).
- Absent, every root renders byte for byte as before.
- `edgeDnsOutputs` names what the records need, for Bunny and Gcore too. The root shows them under
  generic output names (`edge_cname_target` and so on), so no code reads a provider's own.
- `deployment.edgeNames` in the plan records which hostnames the certificate was asked for, and when
  it was applied. Until then `status` and `verify` say HTTPS isn't ready at the edge.

## Addendum: the server's certificate behind any edge, with any DNS (#607, 2026-12-25)

Behind Bunny and Gcore the server got its certificate over HTTP-01 unless the DNS was OpsCrew
Managed DNS. Both answer the challenge path themselves, so it never came, and Bunny then refused the
connection. A domain in one of their DNS services with the other as the edge had no records at the
edge, and `verify` skipped the domain checks for both and for `none`.

### What the official documentation says

- **Bunny** connects with `verify_ssl` only to a
  [publicly trusted certificate for the right hostname](https://bunny.net/docs/cdn/security/origin-tls).
  It can [pass the ACME challenge through](https://bunny.net/docs/cdn/ssl-setup), but the pull zone's
  origin is `https://`, which needs the certificate first.
- **Gcore** checks nothing by default: `proxy_ssl_enabled` is `false`, "Origin SSL certificate
  validation is disabled"
  ([API reference](https://docs.gcore.com/api-reference/cdn/cdn-resources/create-cdn-resource),
  [knowledge base](https://gcore.com/support/articles/360011044218/)).
  [Turning it on](https://docs.gcore.com/cdn/cdn-resource-options/general/enable-origin-ssl-validation)
  needs a CA uploaded to the account.
- **DNS-01 credentials:** Bunny has
  [scoped API keys](https://bunny.net/docs/account/scoped-api-keys) (one permission, one zone, allowed
  IPs, an expiry date); Gcore has
  [API tokens with a role](https://docs.gcore.com/account-settings/create-use-or-delete-a-permanent-api-token),
  for every zone of the account.
- **A CNAME at the apex** works in both DNS services, which answer it with the target's addresses:
  [Gcore](https://docs.gcore.com/dns/dns-records/specify-cname-at-root),
  [Bunny](https://bunny.net/docs/dns/records).

### Decisions

- **Gcore: a certificate the server signs itself,** for every DNS provider. A public one would protect
  nothing more, since Gcore doesn't look at it, and would cost a second credential on the server. The
  deploy makes one file for all three proxies (nginx and OpenLiteSpeed have no internal CA as Caddy
  has). The guide says that the connection is encrypted and the server not verified.
- **Bunny: DNS-01** with Bunny DNS, Gcore DNS or OpsCrew Managed DNS. The credential is a second,
  smaller one on the server, never the one provision uses. `dns.provider: none` is refused before
  anything changes; an app that already runs so gets a warning. Verification is never turned off.
- **Both cross combinations** (Bunny DNS with Gcore's edge and the reverse) pass the edge's target to
  the DNS module, at the apex too.
- **Bunny's two infrastructure plans** now apply to every new app behind it, since a new hostname never
  points there yet. An app that is already deployed keeps its one plan and its bytes.
- **A replaced certificate is loaded.** Caddy skips a configuration that didn't change, and the old
  certificate stays in its memory. Whatever replaces a certificate's files (a renewal, for previews too;
  a deploy with another origin certificate; the previews' setup) makes it load the same configuration
  again with `Cache-Control: must-revalidate`. It does so only when the files differ, since a reload
  ends the open connections of the server's other apps. A folder `.reload` beside the certificate is
  there from before its files change until a reload has succeeded, so a run that was cut off, or a
  reload that failed, is made up for by the next deploy or daily renewal. nginx and OpenLiteSpeed read
  the files on every reload.
- **An app people use gets the server's certificate before its names move** to Bunny: DNS-01 needs no
  traffic at the server, so a failure stops the run with the app as it was. It comes after the
  infrastructure plan when the domain's DNS moves in the same run, or when the app leaves Fastly, whose
  record holds `_acme-challenge`. The visitors' certificate can't come first:
  [Bunny](https://bunny.net/docs/cdn/ssl-setup) issues it only for a name that points at it. The approval
  that moves the names says how long HTTPS fails, for each edge.
- **Names of an earlier domain** go first without an edge too: OpsCrew records the names it wrote in
  OpsCrew Managed DNS at the server, and removes them through a plan of their own once the plan no longer
  has them, or at the teardown. With `dns.provider: none` it can't, so the approval names the records to
  change or delete before it.
- **The DNS-01 credential on the server** is in a file of root's. Whoever holds the app's deploy key can
  become root there, so it is no secret from them; that is why it is a second, smaller one.
- **`status` and `verify`** read the renewing certificate's end date and its last renewal's result on
  the server, read-only, for apps and previews.

### The contract

- **`EdgeProviderDefinition.acmeDns01?`:** the provider's DNS can prove a name for Let's Encrypt: the
  credential's variable, pattern and advice, and the shell lines that write and clear the record.
- **`capabilities.originCertificate?: "public" | "any"`:** `any` when the edge doesn't check it (Gcore).
  Absent, it needs a public one.
- **`deployment.edgeNames.hostnames`** may be empty: no certificate was asked for yet.

## Addendum: a move switches the edge's origin server (#607, 2026-12-25)

`opscrew retarget` refused every app behind Bunny.net, Gcore or Fastly, because it switched by DNS records
and those stay at the edge. It now switches the edge's origin server, between servers OpsCrew creates
at cloud providers.

### Decisions

- **How the origin changes** follows from how `provision` sets it: for Bunny.net and Gcore in the
  move's infrastructure plan, for Fastly (`compact-cidrs`, whose module ignores the backend) through
  its API, by a plan with its own hash. Nothing new can be approved, and no approval covers more.
- **The new server is checked first,** on the server itself: its proxy, started for the check alone, must
  answer as the edge asks it and refuse a request without the secret header (or without the client
  certificate). It is stopped again, so no visitor writes there while the move can still be aborted.
  Behind Bunny.net the server gets its DNS-01 certificate before its first deploy.
- **"The domain resolves to the new server" becomes a proof** that the edge serves from it. The old server
  could answer just the same, so an answer alone shows nothing:
  1. A request to the app's health path, with a random name in `User-Agent` and `X-Request-ID`, is in the
     log of the app's own proxy on the new server. That proxy is there and logs whichever web server is in
     front, and the health path leaves no finding in the app's alerts, as an unknown path would.
  2. Bunny.net documents that it passes a client's headers on; Gcore and Fastly don't say it outright. When
     neither server's log has the request, the app must answer while the one on the old server is
     stopped (or the old server is deleted at its provider).

  Without a proof the move stops, says so, and keeps the old server. `--finish` asks for it again.
- **The plan may change nothing but where visitors go:** the attributes in the plan's JSON are compared,
  and only the address in Bunny.net's `origin` block or Gcore's `origin` entry may differ (with only the
  records there, their address). Both providers' schemas keep every other value over an update, so
  anything else is a change someone made, and it stops with the resource's and the setting's name.
- **The old app stopped for the check starts again, whatever happens:** `retarget.edgeOrigin.checking` is
  written before the stop and goes once the app runs again or the proof is there. A later run, or
  `--finish`, that finds it starts the app before anything that waits.
- **Bunny.net's certificate key can be limited to addresses** ("Allowed IPs"), and
  [can't be changed once made](https://bunny.net/docs/account/scoped-api-keys). The new server's address is
  shown in the terminal alone before its certificate's plan, with what to do. Gcore's
  [API tokens](https://docs.gcore.com/account-settings/create-use-or-delete-a-permanent-api-token) have no
  such limit.
- **The state on disk says which origin the edge has:** `retarget.edgeOrigin.at` is `switching` before the
  change is sent, then `new`, or `old` after an abort, with the time of the proof. A second run goes on
  from there: it never guesses, and `--abort` points the edge back first.
- **Refused before anything changes:** a move to or from the user's own server or Portainer; Bunny.net with
  `dns.provider: none` (the new server can't get the certificate Bunny.net checks); Fastly with
  `httpAllowedFrom: any` (OpsCrew doesn't set its origin then).

### Limits

- One request seen on the new server is the proof; an edge may take a few minutes more to use the new
  origin everywhere. The old server stays until `--finish`.
- A second hostname (`www`) isn't checked by itself.
