# Tasks: mailcow on a server of its own (103)

## Wave 1: plan and design

- [x] **T10301 Research.** `research.md`
- [ ] **T10302 Schema and policy.** `mailServer` in the plan and the declared app, provider facts,
  and the policy checks.
  - Owns: `packages/plan-schema/**`, `packages/providers/**`, `packages/secops/src/policies/**`
  - Accept: FR-10301, FR-10302, D1, D7, SC-10304
  - Effort: medium
- [ ] **T10303 Design.** Sizing, refusals, prices and what the user is told about mail.
  - Owns: `packages/agents/src/design/**`, `packages/agents/src/interview/**`
  - Accept: FR-10302, FR-10303, FR-10309
  - Effort: high

## Wave 2: the server

- [ ] **T10304 Host steps.** Install, admin password, opening the ports, removal.
  - Owns: `packages/connectors/ssh-host/src/**`, `packages/iac-templates/src/pins.ts`
  - Accept: FR-10303 to FR-10307, D2 to D6, SC-10302, SC-10303
  - Effort: high
- [ ] **T10305 Provision, DNS, verify, status, drift and destroy.**
  - Owns: `packages/agents/src/{provision,domain,dns,verify,status,drift,destroy}/**`
  - Accept: FR-10308 to FR-10310, FR-10313, FR-10314, SC-10301
  - Effort: high

## Wave 3: data and guide

- [ ] **T10306 Snapshots and restore.**
  - Owns: `packages/agents/src/snapshot/**`, `packages/iac-templates/src/**`
  - Accept: FR-10311, FR-10312, D8
  - Accept also (lead, 2026-12-23): a restore closes the ports first, then runs the admin password
    and opening steps again, since the database brings back the password of its time; the "secured"
    marker is never trusted. The snapshot holds `mailcow.conf` with the volumes. FR-10308's DMARC and
    old-value rules, and what `rotate` says for mailcow's passwords, are built here too.
  - Effort: high
- [ ] **T10307 Guide page.** Install, first login, sending mail per provider, updates, restore.
  - Owns: `docs/guide/**`
  - Effort: low

## Live checks (the founder)

- [ ] **T10308** SC-10305 on a paid server with a real domain. Start with the admin password step.
  Then check that Docker's `no-new-privileges` (OpsCrew's daemon setting) has no effect on mailcow:
  - After the install, and again after a restart of Docker, every container runs and is healthy.
    `docker inspect` shows whether the option applies to each.
  - The logs of dovecot, postfix, rspamd, sogo, netfilter, dockerapi and watchdog have no "operation
    not permitted" or other privilege errors.
  - Sending, receiving, IMAP login, SOGo login, a netfilter ban and a certificate renewal work. If
    one fails, note which container needs an exception.
