/**
 * Precondition guard refusing operational commands while a game-server runtime migration is
 * recorded in `opscrew/plan.yaml` (`plan.gameServer.migration`, feature 092, FR-9270, plan.md D10).
 *
 * Mirrors the guard pattern of `crypt/guard.ts` and `provision/guard.ts`: returns immediately when
 * no migration is recorded, and refuses before any change with `PHASE_PRECONDITION` naming
 * `opscrew game migrate`, `--finish`, and `--abort` when one is active.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type GameMigration,
  gameServerMigrationOf,
  gameServerRuntimeOf,
} from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { ABORT_COMMAND, FINISH_COMMAND, MIGRATE_COMMAND, runtimeLabel } from "./texts";

/** Plain-English notice for an active game-server runtime migration (`plan.gameServer.migration`). */
export interface GameMigrationInProgress {
  readonly message: string;
  readonly hint: string;
  readonly migration: GameMigration;
}

/** True when `plan` has an active game-server runtime migration (`plan.gameServer.migration`). */
export function hasGameMigration(plan: Pick<DeployPlan, "gameServer">): boolean {
  return gameServerMigrationOf(plan) !== undefined;
}

function migrationFlags(plan: Pick<DeployPlan, "app">, options: { flags?: string } = {}): string {
  if (options.flags !== undefined) return options.flags;
  return plan.app.key === undefined ? "" : ` --app ${plan.app.key}`;
}

/**
 * Returns the plain-English refusal notice when `plan.gameServer.migration` is recorded, or
 * `undefined` when no migration is active.
 */
export function gameMigrationInProgress(
  plan: Pick<DeployPlan, "app" | "gameServer">,
  options: { flags?: string; command?: string } = {},
): GameMigrationInProgress | undefined {
  const migration = gameServerMigrationOf(plan);
  if (migration === undefined) return undefined;
  const flags = migrationFlags(plan, options);
  const from = runtimeLabel(migration.from.runtime);
  const to = runtimeLabel(gameServerRuntimeOf(plan));
  const migrateCmd = `${MIGRATE_COMMAND}${flags}`;
  const finishCmd = `${FINISH_COMMAND}${flags}`;
  const abortCmd = `${ABORT_COMMAND}${flags}`;
  const action = options.command ? `run ${options.command}` : "continue";
  return {
    migration,
    message: `A game-server runtime migration for ${plan.app.name} (${from} to ${to}, step "${migration.step}", id ${migration.id}) is in progress, so OpsCrew cannot ${action} until it is finished or aborted with \`${migrateCmd}\`, \`${finishCmd}\`, or \`${abortCmd}\`. ${NOTHING_CHANGED}`,
    hint: `Run \`${migrateCmd}\` to continue the migration, \`${finishCmd}\` after cutover to delete the old runtime, or \`${abortCmd}\` to restore ${from}.${options.command ? ` Then run \`${options.command}\` again.` : ""}`,
  };
}

/**
 * Refuses with `PHASE_PRECONDITION` before any change while `plan.gameServer.migration` is
 * recorded (FR-9270, plan.md D10). Returns immediately when no migration is recorded.
 */
export function requireNoGameMigration(
  plan: Pick<DeployPlan, "app" | "gameServer">,
  command: string,
  options: { flags?: string } = {},
): void {
  const notice = gameMigrationInProgress(plan, { ...options, command });
  if (notice === undefined) return;
  throw new OpsCrewError("PHASE_PRECONDITION", notice.message, { hint: notice.hint });
}
