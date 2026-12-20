/**
 * Feature 092 (T9213; FR-9270, plan.md D10): reports an active game-server runtime migration in
 * `opscrew drift` while suppressing proposed changes to the game's steps (`linuxgsm`, `game-agent`,
 * `game-migrate`) until the migration finishes or aborts.
 */
import { type DeployPlan, gameServerMigrationOf, gameServerRuntimeOf } from "@opscrew/plan-schema";
import {
  ABORT_COMMAND,
  FINISH_COMMAND,
  MIGRATE_COMMAND,
  runtimeLabel,
} from "../game-migrate/texts";

/**
 * Plain-English drift note describing an active `plan.gameServer.migration`, or `undefined` when
 * no migration is recorded.
 */
export function gameMigrationDriftNote(
  plan: Pick<DeployPlan, "app" | "gameServer">,
  flags = "",
): string | undefined {
  const migration = gameServerMigrationOf(plan);
  if (migration === undefined) return undefined;
  const from = runtimeLabel(migration.from.runtime);
  const to = runtimeLabel(gameServerRuntimeOf(plan));
  return `A game-server runtime migration for ${plan.app.name} (${from} to ${to}, step "${migration.step}", id ${migration.id}) is in progress: drift proposes no changes to the game's steps until it ends. Run \`${MIGRATE_COMMAND}${flags}\` to continue, \`${FINISH_COMMAND}${flags}\` after cutover, or \`${ABORT_COMMAND}${flags}\` to roll back.`;
}
