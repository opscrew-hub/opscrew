/**
 * The shared "locked after reboot" sentence for encrypted environments (feature 081, T8113;
 * Plan design 1, FR-8106). Used by `opscrew design`'s summary, the `data-crypt` host plan text,
 * and `opscrew reboot`'s plan so every surface states the exact same trade-off.
 */
import { listText } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { checkInterval } from "../check/design";
import type { CheckSettings } from "../check/settings";

/** Options controlling the locked-after-reboot sentence's wording. */
export interface LockedSentenceOptions {
  /**
   * Whether the scheduled check (`observability.check.enabled`) is active for this environment.
   * Defaults to `true` (prod's default).
   */
  checkEnabled?: boolean;
  /**
   * Interval in minutes at which the scheduled check runs (defaults to `checkInterval(settings,
   * isPublic)` — 15 for public repositories, 60 for private).
   */
  intervalMinutes?: number;
  /** Whether the GitHub environment requires manual reviewer approval before jobs run. */
  hasReviewers?: boolean;
}

/**
 * Returns the plain-English sentence describing what happens to an encrypted environment after a
 * server reboot (FR-8106):
 * - With the scheduled check on: names deploy, the scheduled check (`every N minutes`), and
 *   `opscrew unlock`.
 * - With the scheduled check off: names only deploy and `opscrew unlock`.
 * - With GitHub environment reviewers: adds a note that the scheduled unlock job waits for that
 *   approval before opening the data.
 */
export function lockedAfterRebootSentence(options: LockedSentenceOptions = {}): string {
  const checkEnabled = options.checkEnabled ?? true;
  const interval = options.intervalMinutes ?? 60;
  const base = checkEnabled
    ? `After a reboot, the data stays locked until the next deploy, the scheduled check (every ${interval} minutes) or \`opscrew unlock\` opens it; until then the site answers 503.`
    : "After a reboot, the data stays locked until the next deploy or `opscrew unlock` opens it; until then the site answers 503.";
  if (options.hasReviewers === true) {
    return checkEnabled
      ? `${base} Because this GitHub environment requires a reviewer, the scheduled unlock job waits for that approval before opening the data.`
      : `${base} Because this GitHub environment requires a reviewer, a deploy waits for that approval before opening the data.`;
  }
  return base;
}

/**
 * Derives {@link LockedSentenceOptions} from `plan` and repository-level check settings.
 */
export function lockedSentenceForPlan(
  plan: Pick<DeployPlan, "observability" | "environment">,
  o: {
    checkSettings?: CheckSettings | undefined;
    isPublic?: boolean;
    hasReviewers?: boolean;
  } = {},
): string {
  const isProd = plan.environment?.name === undefined;
  const checkEnabled = plan.observability?.check?.enabled ?? isProd;
  const intervalMinutes = checkInterval(
    o.checkSettings ?? plan.observability?.check,
    o.isPublic ?? false,
  );
  return lockedAfterRebootSentence({
    checkEnabled,
    intervalMinutes,
    ...(o.hasReviewers === undefined ? {} : { hasReviewers: o.hasReviewers }),
  });
}

/**
 * Why encryption at rest can't be turned on for an app with a database rebuilt into a folder of its
 * own (`deployment.postgresDataGenerations`): the move into the volume doesn't cover that folder.
 * Undefined when there is none.
 */
export function rebuiltDatabaseSentence(
  generations: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const names = Object.keys(generations ?? {}).map((name) => `"${name}"`);
  if (names.length === 0) return undefined;
  return `The data of ${listText(names)} was rebuilt into a folder of its own on the server, which OpsCrew can't move into an encrypted volume, so encryption at rest (dataEncryption) can't be turned on for this environment.`;
}
