/**
 * Placeholder phase module for `prepare`, `hold`, `settle` and `release` of the `game-migrate`
 * host step (feature 092, filled by T9205). Fails closed until implemented.
 */
import { OpsCrewError } from "@opscrew/core";
import type { GameMigrateStepParams } from "./game-migrate";
import type { StepScripts } from "./steps";

export type GameMigrateHoldPhase = "prepare" | "hold" | "settle" | "release";

export function gameMigrateHoldScripts(
  params: GameMigrateStepParams,
  phase: GameMigrateHoldPhase,
): StepScripts {
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This step isn't built yet (game-migrate phase "${phase}" for "${params.app}").`,
  );
}
