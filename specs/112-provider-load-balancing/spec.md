# Specification: Load balancing that survives the front server (112)

**Feature:** `112` · **Target release:** 0.2.18 · **Origin:** the roadmap (the founder, 2026-12-26) ·
**Facts:** [research.md](research.md) · **Bounds:** ADR 0042, amendment of 2026-12-27

## Goal

An app on several servers keeps serving when its main server fails, and still scales. The provider's load
balancer takes the visitors, and no program needs a key that can change it.

## Functional requirements

- **FR-11201 (together):** `scaling.loadBalancer.kind: provider` and web autoscaling with kept servers work in one
  plan, on Hetzner and DigitalOcean.
- **FR-11202 (the gate):** each web server has a small gate that answers the balancer's health check on a port of its
  own. It passes the app's own check on while its copy is in, and answers 503 while it is out. Only the
  balancer reaches that port.
- **FR-11203 (in and out):** a copy joins only once it is healthy. Before it is stopped, its gate closes, the
  balancer's checks get time to see it, and open requests get the drain time.
- **FR-11204 (self-start):** a kept copy that hasn't heard from the scaling program for 10 minutes starts itself and
  opens its gate, within the approved copies and cost. It doesn't while the app is held, stopped, locked,
  paused or in a canary. It never stops itself, and `opscrew status` shows that it happened.
- **FR-11205 (back to normal):** when the program answers again, it takes over from the state it finds and doesn't
  stop copies before its usual cooldown.
- **FR-11206 (told plainly):** design and the guide say what still stops with the main server: deploys,
  scheduled jobs, scaling, and every service placed there. With a database there, design warns that the app
  doesn't survive that server, and how to place it elsewhere. They also say that a standby is promoted by hand.
- **FR-11207 (still refused, with the reason):** servers on demand behind a provider's balancer, canary releases, and
  an app on a server that other apps share.

## Out of scope in this version

- Balancers of other providers, a server that only balances, and a pair of them.
- Replacing a lost main server behind a provider's balancer, and deploys while it is down.

## Success criteria

- **SC-11201:** with the main server gone, a stopped copy serves within 11 minutes, with nobody doing anything.
- **SC-11202:** scaling in under steady load loses no request in the container test.
- **SC-11203:** plans without this combination render byte-identical files and host plans.
