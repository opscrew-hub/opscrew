# Implementation Plan: Bare-metal LinuxGSM runtime (082)

**Branch:** `gemini/082-bare-metal-linuxgsm` · **Issue:** #346 · **Target:** `0.2.16`

## Architecture

1. **Wave 1 — Contracts, Schema & SecOps (`@opscrew/plan-schema`, `schemas/`, `@opscrew/secops`, ADR 0043):**
   - Add `GAME_SERVER_RUNTIMES = ["docker", "linuxgsm"]`, `LINUXGSM_SERVER_SCRIPT_RE`,
     `ALLOWED_LINUXGSM_APT_PACKAGES`, `LinuxGsmConfigSchema`, and cross-field refinements in
     `packages/plan-schema/src/game-server.ts`, `declared.ts`, and `plan.ts`.
   - Regenerate `schemas/declared.schema.json` and `schemas/plan.schema.json` so `templates`,
     `gamesrv`, and `opscrew-control-plane` immediately have the exact JSON Schema.
   - Extend `packages/secops/src/policies/game-server.ts` to validate bare-metal LinuxGSM rules
     (allowlisted `aptPackages`, `serverScript`, no `attach` console, single-app/non-shared server).
   - Append the bare-metal LinuxGSM amendment to `docs/adr/0043-game-server-standing-approval.md`.
2. **Wave 2 — Pinned LinuxGSM & `ssh-host` Host Step (`@opscrew/iac-templates`, `@opscrew/connector-ssh-host`):**
   - Pin `LINUXGSM` (`v26.6.0`, commit `9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f`, SHA-256
     `f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e`) in `packages/iac-templates/src/pins.ts`.
   - Add `packages/connectors/ssh-host/src/linuxgsm.ts` + `linuxgsm.test.ts` (user `gamesrv-<app>`,
     `/srv/gamesrv/<app>`, allowlisted apt deps, SHA-256-verified `linuxgsm.sh`, hardened
     `opscrew-gamesrv-<app>.service`, fixed-argument sudoers for `opscrew-game-agent-<app>.service`,
     inspect, plan, apply, teardown).
3. **Wave 3 — Agents Wiring, Bare-Metal Action Agent & Guide (`@opscrew/agents`, `docs/guide/`):**
   - Propagate `declared.game.runtime` and `declared.game.linuxgsm` in `design` (defaulting
     `console` to `"linuxgsm"`, refusing `shares` and non-server targets).
   - Wire `planLinuxGsm` into `provision` and `destroy`, skipping Docker app-image build/Compose
     app service when `gameServer.runtime === "linuxgsm"`.
   - Document bare-metal LinuxGSM as first choice and Docker as opt-in second choice in
     `docs/guide/game-server-agent.md`.
