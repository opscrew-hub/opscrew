/**
 * Placeholder phase module for `backup` and `seed-docker` of the `game-migrate` host step
 * (feature 092, filled by T9206). Fails closed until implemented.
 */
import { OpsCrewError } from "@opscrew/core";
import type { GameMigrateStepParams } from "./game-migrate";
import type { StepScripts } from "./steps";

export type GameMigrateCopyPhase = "backup" | "seed-docker";

export function gameMigrateCopyScripts(
  params: GameMigrateStepParams,
  phase: GameMigrateCopyPhase,
): StepScripts {
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This step isn't built yet (game-migrate phase "${phase}" for "${params.app}").`,
  );
}
