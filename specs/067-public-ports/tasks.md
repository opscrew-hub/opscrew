# Tasks: Public ports outside the web edge (Feature 067)

## Wave 1: Spec, Schema & Declared-App Wiring

- [x] T6700 Write `specs/067-public-ports/{research.md,spec.md,plan.md,tasks.md}`
- [x] T6701 Add `packages/plan-schema/src/public-ports.ts` (`PublicPortProtocolSchema`,
  `PublicPortSchema`, `PublicPortsSchema`, `checkPublicPorts`, `publicPortsOf`,
  `hasMailPublicPorts`, `MAIL_PUBLIC_PORTS`, `formatPublicPort`) and unit tests
- [x] T6702 Wire `app.publicPorts` into `DeployPlanFieldsSchema`, `DeployPlanObjectSchema`,
  `DeclaredWebSchema`, and `packages/plan-schema/src/index.ts`; regenerate
  `schemas/plan.schema.json` and `schemas/declared.schema.json`
- [x] T6703 Wire `app.publicPorts` through `packages/agents/src/declared/apply.ts`,
  `packages/agents/src/design/strategy.ts`, `packages/agents/src/design/kept-edits.ts`, and
  `packages/agents/src/environments/shared-parts.ts` with unit tests
- [x] T6704 Run `pnpm lint`, typecheck, and test suites across `@opscrew/plan-schema` and
  `@opscrew/agents`; open Wave 1 PR

## Wave 2: Compose Runtime & Server/Cloud Firewalls

> Release sequencing: do not cut a release between Wave 1 and Wave 2 so `app.publicPorts` never ships in a release where it validates without opening ports.

- [x] T6705 Render Compose `ports` bindings for `app.publicPorts` in `@opscrew/iac-templates`
- [x] T6706 Add `public_ports` input variable and inbound rules across all cloud provider Terraform
  modules, connector-managed `wanted_firewalls`, and `server-firewall.sh.tftpl`, with host-facts
  collision checks (SSH port, WireGuard networks, monitoring agents, other apps/listeners) refused
  before firewall approval
- [x] T6707 Open declared `publicPorts` in own-server UFW host plans (`@opscrew/connector-ssh-host`),
  with host-facts collision checks (SSH port, shared-server apps, WireGuard networks, monitoring
  agents, host listeners) refused before firewall approval

## Wave 3: SecOps, Verify/Status, PTR Guidance & Docs

- [ ] T6708 Update `@opscrew/secops` firewall/policy rules to permit plan-declared `publicPorts`
- [ ] T6709 Surface mail PTR / outbound port-25 guidance, proxied-DNS warnings, and public port
  listings in `provision`, `verify`, and `status`
- [ ] T6710 Write `docs/guide/public-ports.md` and cross-link from README / docs
