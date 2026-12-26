/**
 * Deterministic pre-start migration id derivation and local used-id history (issue #632 item 5).
 *
 * Before a migration starts (`step: "started"`), repeated `--plan-only` runs and the first real
 * run with `--approve <hash>` derive the exact same migration id (`m-YYYYMMDD-<6 hex>`) for the
 * same source and destination plans so printed host-plan hashes match. Once a move starts (or
 * finishes, aborts, or rolls back), its id is recorded in `.opscrew/game-migrate-history.json` so
 * a later move of the same app always gets a fresh, distinct id — even when retrying the exact
 * same source and destination plans after an abort or finish.
 */
import { join } from "node:path";
import { GAME_MIGRATION_ID_RE } from "@opscrew/connector-ssh-host";
import {
  canonicalJson,
  ensureStateDir,
  type ProjectPaths,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { type DeployPlan, gameServerRuntimeOf } from "@opscrew/plan-schema";
import { z } from "zod";

const HISTORY_FILE = "game-migrate-history.json";

const GameMigrateHistorySchema = z.strictObject({
  schemaVersion: z.literal(1),
  usedIds: z.array(z.string().regex(GAME_MIGRATION_ID_RE)),
});

/** Reads previously started/finished/aborted migration ids recorded locally in `.opscrew/`. */
export async function readUsedMigrationIds(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<Set<string>> {
  const raw = await readTextIfExists(join(paths.stateDir, HISTORY_FILE));
  if (raw === undefined) return new Set();
  try {
    const parsed = GameMigrateHistorySchema.safeParse(JSON.parse(raw));
    return parsed.success ? new Set(parsed.data.usedIds) : new Set();
  } catch {
    return new Set();
  }
}

/**
 * Records a migration id as used in `.opscrew/game-migrate-history.json`.
 * Never called during `--plan-only`; called once a move actually starts, finishes, aborts, or
 * rolls back.
 */
export async function recordUsedMigrationId(
  paths: Pick<ProjectPaths, "stateDir">,
  id: string,
): Promise<void> {
  if (!GAME_MIGRATION_ID_RE.test(id)) return;
  const existing = await readUsedMigrationIds(paths);
  if (existing.has(id)) return;
  existing.add(id);
  await ensureStateDir(paths.stateDir);
  const payload = {
    schemaVersion: 1 as const,
    usedIds: [...existing].sort(),
  };
  await writeFileAtomic(
    join(paths.stateDir, HISTORY_FILE),
    `${JSON.stringify(payload, null, 2)}\n`,
  );
}

function datePartFor(destination: Pick<DeployPlan, "updatedAt">, now: Date): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(destination.updatedAt);
  if (match !== null) {
    return `${match[1]}${match[2]}${match[3]}`;
  }
  const yyyy = String(now.getUTCFullYear()).padStart(4, "0");
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

export interface DeriveMigrationIdInput {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly usedIds?: ReadonlySet<string> | undefined;
  readonly now?: Date | undefined;
}

/**
 * Deterministically derives a migration id matching `^m-[0-9]{8}-[0-9a-f]{6}$` from `source` and
 * `destination` while skipping any id in `usedIds`.
 */
export function deriveMigrationId(input: DeriveMigrationIdInput): string {
  const { source, destination, usedIds, now = new Date() } = input;
  const datePart = datePartFor(destination, now);
  const fromRuntime = gameServerRuntimeOf(source);
  const toRuntime = gameServerRuntimeOf(destination);

  for (let attempt = 0; attempt < 10_000; attempt++) {
    const digest = sha256Hex(
      canonicalJson({
        v: 1,
        app: destination.app.name,
        from: fromRuntime,
        to: toRuntime,
        source,
        destination,
        attempt,
      }),
    );
    const candidate = `m-${datePart}-${digest.slice(0, 6)}`;
    if (usedIds === undefined || !usedIds.has(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not derive an unused game migration id.");
}
