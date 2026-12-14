# Tasks: Bare-metal LinuxGSM runtime (082)

**Issue:** #346 · **Target:** `0.2.16`

## Wave 1: Schema, ADR 0043 Amendment & SecOps (unblocks templates/gamesrv/control-plane)

- [x] **T8201** ADR 0043 bare-metal LinuxGSM amendment (`docs/adr/0043-game-server-standing-approval.md`)
- [x] **T8202** `plan-schema` bare-metal LinuxGSM runtime (`game-server.ts`, `declared.ts`, `plan.ts`, `gen:schemas`) + unit tests
- [x] **T8203** `secops` bare-metal LinuxGSM policy rules (`policies/game-server.ts`) + unit tests

## Wave 2: Pinned LinuxGSM & `ssh-host` Host Plan

- [ ] **T8204** Pin LinuxGSM `v26.6.0` commit & SHA-256 in `packages/iac-templates/src/pins.ts`
- [ ] **T8205** `ssh-host` `linuxgsm` host step (`linuxgsm.ts`, systemd unit, sudoers, inspect, plan, teardown) + shell tests

## Wave 3: Agents Wiring & Guide

- [ ] **T8206** `agents` design & provision/destroy wiring for `gameServer.runtime: "linuxgsm"` + tests
- [ ] **T8207** Update `docs/guide/game-server-agent.md` documenting bare-metal LinuxGSM as first choice and Docker as opt-in second choice
