# Tasks: Tailscale and Headscale Private Mesh Network (Feature 056)

## PR 1: Mesh-Only & Mixed Mode, Host Filter, Automated ACLs, CLI, and Docs

- [x] **T5601** Research Tailscale (reusable non-ephemeral auth keys, tags, Policy API v2 with OAuth `policy_file` scope, Personal plan non-commercial notice) and Headscale (`v0.29.8`, BSD-3-Clause, sequential minor-version upgrades, autogroup gap vs Tailscale, `headscale policy check --file`, `policy get/set`, mobile/desktop custom login server) in `specs/056-tailscale-headscale/research.md`.
- [x] **T5602** Write and keep `spec.md`, `plan.md`, and `tasks.md` under `specs/056-tailscale-headscale/` aligned with the two-PR split and review findings.
- [x] **T5603** Add `TAILSCALE_INTERFACE`, `MeshTagSchema`, `MeshControlUrlSchema`, `tskey-`/`hskey-` redaction rules, and `fakeSecret("tailscale-key" | "headscale-key")` in `@opscrew/core`; add mesh-only `NetworkSchema` (`mesh.nodes`, optional `range`, `isMeshOnlyNetwork`, `networkMemberAddress`, `networkSshInterface`) in `@opscrew/plan-schema` and regenerate `schemas/plan.schema.json`.
- [x] **T5604** Implement Tailscale/Headscale ACL policy renderer (no `autogroup:admin` on Headscale), non-destructive `mergeMeshAclPolicy` & `removeMeshAclPolicy` (raw HuJSON diff, conflict refusal, legacy `"ACLs"`/`"TagOwners"` casing, empty-Headscale detection), pinned Headscale `v0.29.8` config/compose renderer, and operator join guidance in `@opscrew/iac-templates`.
- [x] **T5605** Implement hash-approved `tailscale-mesh` host step (stdin-only `tailscaleAuthKey`, Docker `tailscaled` reboot drop-in, `tailscale status --json --peers=false` + `tailscale debug prefs` hostname/tags/controlUrl check, Headscale `headscale policy check --file` & trailing-newline hash normalization), host-side `tailscale0` `planMeshNetworkFilter`, `tailscale0` `public-ssh`, and read-only `TAILSCALE_INSPECT_SNIPPET` / `readHeadscalePolicy` in `@opscrew/connector-ssh-host`.
- [x] **T5606** Wire mesh-only & mixed-mode `vpnMesh` (Tailscale Policy API v2 OAuth merge/validate/write/remove, Headscale CLI policy apply/remove + empty allow-all warning, `mesh.nodes` recording, `--remove` guards for closed public SSH / extra servers / private services), mesh-only `applyNetworkPlans` (`tailscale0` `network-filter` with zero WireGuard steps), `secure --close-public-ssh`/`--open-public-ssh`, `privateReach`, `readNetwork`, `networkStatusLines`, `vpnList`, `serversDrift`, and `opscrew vpn mesh` CLI.
- [x] **T5607** Document Tailscale, Headscale `v0.29.8`, mesh-only host filtering, Docker reboot ordering, mixed-mode SSH rules, automated ACLs, and `--remove` cleanup in `docs/guide/private-network.md` and verify `shared-prose.test.ts`.
- [x] **T5608** Run Biome, affected Vitest suites, `tsc --noEmit` across all touched packages, and `opscrew` CLI build; push to `fork` and answer PR `#132` review comments.

## PR 2 (Follow-Up): Self-Hosted Headscale Coordinator Add-On

- [x] **T5609** Deploy and manage a self-hosted Headscale `v0.29.8` coordinator behind TLS on the user's own server through OpsCrew's Caddy edge proxy, with pinned version tracking in `plan.yaml` and sequential minor-version upgrade checks.
