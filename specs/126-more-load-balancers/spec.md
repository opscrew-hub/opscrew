# Specification: load balancers of more providers, canaries behind them, and a lost main server (126)

**Feature:** `126` · **Target release:** 0.2.19 · **Origin:** 112's open part, on the roadmap since 2027-01-01 ·
**Facts:** [research.md](research.md) · **Bounds:** ADR 0042 (its amendment of 2026-12-27), constitution I

## Goal

An app on several servers can use its provider's load balancer at five more providers. It can try a release on
a share of its visitors there, and it gets a new main server when the old one is gone. As in 112, no server holds
a key that can change the balancer.

## Functional requirements

**More providers**

- **FR-12601:** `scaling.loadBalancer.kind: provider` works on Vultr, Scaleway, OVHcloud Public Cloud, Akamai (Linode)
  and UpCloud as it does on Hetzner and DigitalOcean: the same plan fields, steps, approval, `status` and removal,
  with web autoscaling of kept servers.
- **FR-12602:** a server joins and leaves only by its health check. Where a balancer can't check another port than
  the one that visitors use, the check is a path of OpsCrew's own on that port.
- **FR-12603:** only the balancer reaches the servers' traffic and check ports. Where the balancer itself can filter
  by source, it lets in only Cloudflare. Where it can't, the plan asks for `httpAllowedFrom: any`, as today.
- **FR-12604:** design offers only sizes that keep serving when one of the balancer's own machines fails, by the
  provider's words, and shows the price with its currency. On UpCloud those are the plans with two nodes.
- **FR-12605:** what joining the provider's private network does to a running server (a restart, a pause) is in the
  approval before it happens, and the servers join one at a time.
- **FR-12606:** the other providers stay refused, each with its reason in the guide: no health check that can take a
  server out (Contabo), no API for it (Kamatera), none at all (netcup, Proxmox), and not settled yet (IONOS,
  OVHcloud VPS).

**Canary releases**

- **FR-12607:** `scaling.canary` works behind a provider's balancer at all seven providers, with the same commands,
  shares and approvals as behind the app's own front server. The same visitor stays on the same release.
- **FR-12608:** `canary abort` brings every visitor back to the current release within seconds, without the
  balancer or the provider's API.

**A lost main server**

- **FR-12609:** `opscrew retarget --server-lost app` works for an app behind a provider's balancer. The other servers
  go on serving. The new server gets visitors only after its health check passes, and DNS doesn't change.
- **FR-12610:** it takes the steps and refusals it has without a balancer: the server must be really gone, a
  standby is promoted first, data comes from the copies off the server, and each plan is approved by hash.
- **FR-12611:** stopped at any step, the same command goes on. At no step does a plan take a serving server out of the
  balancer, or delete a server, a volume or a snapshot.

## Out of scope in this version

- **Deploys while the main server is gone,** without replacing it. Uploads, migrations and scheduled jobs have one
  home, and a second one would mean two servers that both believe they are the main one. Until it is replaced, the
  app serves the release it has. This stays on the roadmap.
- Servers on demand behind a provider's balancer, a server that only balances, and a pair of them.
- IONOS's and OVHcloud's separate balancer for VPS, until research.md's R11 questions are answered.

## Success criteria

- **SC-12601:** adding an eighth provider with a fitting balancer changes only its own package and generated lists.
- **SC-12602:** in the container test, scaling in and a closed gate lose no request, with both kinds of check.
- **SC-12603:** with two servers and a canary at 20 percent, one visitor never changes release while the balancer
  sends their requests to both. After `abort` nobody gets the canary.
- **SC-12604:** a lost main server is replaced in the test while a client keeps calling the app, and none of its
  requests fails because of the replacement.
- **SC-12605:** plans without these combinations, and existing ones on Hetzner and DigitalOcean, render
  byte-identical files and host plans.
