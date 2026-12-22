/**
 * Shared leaf regex constants for bare-metal LinuxGSM and game runtime migration
 * (feature 082, feature 092). Kept in a zero-dependency leaf module so `linuxgsm.ts`
 * and `game-migrate.ts` share them without circular module initialization.
 */

/** Strict LinuxGSM server script name (e.g. `valheimserver`, `cs2server`, `mcserver`). */
export const LINUXGSM_SERVER_SCRIPT_RE = /^[a-z][a-z0-9]{1,31}$/;

/** Migration id pattern matching `gameServer.migration.id` (FR-9201, FR-9221). */
export const GAME_MIGRATION_ID_RE = /^m-[0-9]{8}-[0-9a-f]{6}$/;
