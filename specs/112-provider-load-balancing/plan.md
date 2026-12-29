# Implementation plan: Load balancing that survives the front server (112)

## Decisions (lead, 2026-12-27)

- **D1, the health check decides, not the provider's API** (research R22, R25). The targets never change, so
  OpenTofu's state never drifts and no key is needed.
- **D2, the gate is part of the app's own proxy on each web server,** as one more listener with an on/off file,
  not a new container. Its port gets the source limits that port 18090 has today: Hetzner's `DOCKER-USER`
  rule and DigitalOcean's firewall rule.
- **D3, leaving the load:** close the gate, wait for the check's interval times its retries, then the drain
  time, then stop. The waits come from the same constants that write the balancer's check.
- **D4, self-start:** a timer on each kept copy, installed by the host plan. "Heard from" is the program's
  `status` call, which already comes every minute. The timer runs the same start command that the program
  uses, so there is one way to start a copy.
- **D5, a deploy stays the main server's work.** A copy that started itself runs the release it holds. When
  the main server is back, the existing comparison of releases brings it up to date.
- **D6, warn about a database on the main server, don't refuse:** scaling behind the balancer is useful without
  surviving that server too.
- **D7, not proved until a live test:** what each provider does with open connections when a target fails its
  check, and when every target does. The guide marks both.

## Shared files

`packages/plan-schema`: two refusals lifted for kept servers (`placement.ts`, `controller-policies.ts`). ADR 0042 is
amended in this branch.

## Constitution check

- **I:** the widened standing approval is written in ADR 0042 and approved by the founder. It is installed only by a
  host plan approved by hash, and the target enforces it.
- **X:** no new server, container or dependency.
