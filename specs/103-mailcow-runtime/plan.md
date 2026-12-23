# Implementation plan: mailcow on a server of its own (103)

## Decisions (lead, 2026-12-23)

- **D1, a runtime beside LinuxGSM's:** the plan gets an optional top-level `mailServer`, and
  everything specific sits in a few modules named for it. Build, deploy workflow and proxy are
  skipped as they are for a native game.
- **D2, host steps in `ssh-host`:** `mailcow-install`, `mailcow-admin` and `mailcow-open`, in the
  approved host plan. Each reads what is there first, so a stopped run continues.
- **D3, the pin:** `MAILCOW` in `pins.ts`: tag `2026-12a` and its commit. The clone is checked
  against the commit; the local branch has mailcow's stable branch as its upstream, because its
  scripts expect one.
- **D4, no questions:** `generate_config.sh` gets its answers from the environment, then OpsCrew
  writes the settings it has no option for before the first start. IPv6 stays on where the server
  has it: turning it off can make the server an open relay (research 7).
- **D5, the admin password** goes through mailcow's API from the server itself. The call isn't in
  its reference, so the live check comes first among them. The API key accepts only the server.
- **D6, certificates:** mailcow's own, by HTTP. OpsCrew's proxy isn't installed.
- **D7, provider facts:** an optional `outgoingMail` in each provider's `declaration.json`: open,
  on request or unknown, with the provider's page. No code names a provider.
- **D8, restore answers the script's menu:** it has no flags. OpsCrew feeds it the choices and stops
  when a question isn't the expected one.
- **D9, no runner, no standing approval,** and nothing on the server acts by itself except
  mailcow's own jobs and the snapshots the user schedules.

## Constitution check

- **Approvals:** the host plan and the DNS plan, each by hash. Restore and destroy need typing.
- **Privilege:** mailcow's containers can control the server. That is why it gets one of its own,
  and the plan says so before the approval.
- **Secrets:** FR-10305 and SC-10302.
