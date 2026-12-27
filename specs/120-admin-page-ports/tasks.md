# Tasks: An admin page's port (120)

Read `spec.md`, `plan.md` and `research.md` first. One pull request for wave 1. Test first.

## Wave 1: over the app's private network

- [ ] T12001 (shared: plan-schema) `adminPorts` and the `admin` grant
  - **Owns:** `packages/plan-schema/src/admin-ports.ts` and its test, `packages/plan-schema/src/{plan,placement}.ts`
    and their tests, `packages/plan-schema/schemas/**`
  - **Accept:** FR-12001, the schema's part of FR-12006, D2, D4, D7. One test per refusal. A plan without the field
    parses as before.
  - **Effort:** high.
- [ ] T12002 A Docker page on the WireGuard address
  - **Owns:** `packages/iac-templates/src/runtime/{network,components,companions}.ts`,
    `packages/agents/src/network/**`, and their tests
  - **Depends:** T12001
  - **Accept:** FR-12002, D3, SC-12002. Without a grant the port is not published at all. The filter admits only
    the granted device.
  - **Effort:** high.
- [ ] T12003 The ufw rule for a game without Docker
  - **Owns:** `packages/connectors/ssh-host/src/**` (the new step and its reads), and their tests
  - **Depends:** T12001
  - **Accept:** D5, D6. Adding twice changes nothing, removing leaves every other rule as it was, and an open or
    inactive ufw stops the plan before any change. A container test on real ufw shows SC-12001.
  - **Effort:** xhigh.
- [ ] T12004 `vpn grant` and `vpn revoke` for a page
  - **Owns:** `packages/agents/src/vpn/**`, `packages/agents/src/destroy/**` (the rule's removal),
    `packages/cli/src/commands/vpn.ts`, and their tests
  - **Depends:** T12002, T12003
  - **Accept:** FR-12003 to FR-12006, D8, SC-12003. The approval's text names the page and the device. A rerun
    after a stop finishes the grant. No password of a page appears in a plan, an output or the audit log.
  - **Effort:** xhigh.
- [ ] T12005 Design, status and the guide
  - **Owns:** `packages/agents/src/design/**` (summary lines), `packages/agents/src/status/**` (who may open which
    page), `docs/guide/{vpn,game-server-agent,linuxgsm}.md` or the pages that hold these topics,
    `docs/e2e-coverage.md`
  - **Depends:** T12004
  - **Accept:** FR-12004, FR-12007. The guide marks what research R8 to R11 couldn't confirm.
  - **Effort:** medium.

## Wave 2: public (on hold until the founder decides, `plan.md`)

- [ ] T12006 (**on hold**) `public` with its hostname and gate, in the schema, design and the approval
- [ ] T12007 (**on hold**) The edge in front of a page, on Docker and on a game's host, with the port closed around it

## Later, after the release

- [ ] T12008 (live, the founder) 7 Days to Die's dashboard from a granted device, from another device and from
  the internet; the first web user; the result in `docs/e2e-coverage.md`
