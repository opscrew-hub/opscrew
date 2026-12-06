# Implementation Plan: Public ports outside the web edge (Feature 067)

**Branch**: `feat/067-public-ports-w1` (Wave 1) | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

## Technical Decisions

1. **Field location (`app.publicPorts`):** Placed under `app` alongside `port`, `healthPath`, and
   `healthCheck` in both `DeployPlanSchema` and `DeclaredAppSchema` (consistent with 066 and 068).
2. **Same port on TCP & UDP:** Uniqueness key is `${protocol}:${port}`, allowing e.g. `27015/tcp`
   and `27015/udp` together while preventing duplicate rules.
3. **Optional `containerPort`:** Defaults to `port` when omitted, enabling rootless containers to
   listen on unprivileged ports (e.g. `containerPort: 2525`) mapped from public port `25`.
4. **Reserved ports enforced in schema:** `22/tcp`, `80/tcp`, `443/tcp`, `443/udp` are always
   refused in `PublicPortSchema` (and therefore refused identically in both `declared.yaml` and
   `plan.yaml`). Cross-field collisions (WireGuard UDP port, Gitea SSH TCP port, target, strategy,
   scaling, previews) are enforced in `checkPublicPorts` on `DeployPlanObjectSchema`.
5. **Wave split:**
   - **Wave 1 (this branch):** `specs/067-public-ports/*`, `packages/plan-schema` (`public-ports.ts`,
     `plan.ts`, `declared.ts`, `index.ts`, regenerated JSON schemas, comprehensive tests), and
     `packages/agents` declared/design/shared-parts wiring (`declared/apply.ts`, `design/kept-edits.ts`,
     `design/strategy.ts`, `environments/shared-parts.ts`, tests).
   - **Wave 2 (follow-up PR):** Compose `ports` rendering, all 10 cloud provider Terraform modules +
     connector firewall outputs + `server-firewall.sh.tftpl` + own-server UFW host plans.
   - **Wave 3 (follow-up PR):** `@opscrew/secops` firewall policy updates, `provision`/`verify`/`status`
     reporting & mail PTR guidance, and `docs/guide/public-ports.md`.

## Constitution Check

- **Principle I (Hash-bound approvals):** All firewall and Compose changes flow through existing
  hash-approved OpenTofu and host plans; no out-of-band mutations.
- **Principle IV (No secrets):** `publicPorts` holds only integer port numbers, `"tcp"|"udp"`, and
  short plain-text purpose descriptions; no credentials or host addresses.
