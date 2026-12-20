/**
 * Placeholder phase module for `purge-source` and `discard` of the `game-migrate` host step
 * (feature 092, filled by T9208). Fails closed until implemented.
 */
import { OpsCrewError } from "@opscrew/core";
import type { GameMigrateStepParams } from "./game-migrate";
import type { StepScripts } from "./steps";

export type GameMigrateEndPhase = "purge-source" | "discard";

export function gameMigrateEndScripts(
  params: GameMigrateStepParams,
  phase: GameMigrateEndPhase,
): StepScripts {
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This step isn't built yet (game-migrate phase "${phase}" for "${params.app}").`,
  );
}
