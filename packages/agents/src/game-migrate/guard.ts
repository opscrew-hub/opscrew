/**
 * Precondition guards refusing operational commands while a game-server runtime migration is
 * recorded (`plan.gameServer.migration`, feature 092, FR-9270, plan.md D10) OR when a deployed
 * game was switched between Docker and bare-metal LinuxGSM in `opscrew/plan.yaml` without
 * migrating it through `opscrew game migrate` (issue #632: two games must never run together).
 */
import { join } from "node:path";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import { runtimeDir, workflowStepPaths } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type GameMigration,
  type GameServerRuntime,
  gameServerMigrationOf,
  gameServerRuntimeOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { planFile } from "../runners/words";
import { hasDeployment } from "../shared";
import { asLastProvisioned } from "../shared/provisioned-plan";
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
  plan: Pick<DeployPlan, "app" | "gameServer"> & { environment?: DeployPlan["environment"] },
  options: { flags?: string; command?: string; forDestroy?: boolean } = {},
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
  const baseHint = `Run \`${migrateCmd}\` to continue the migration, \`${finishCmd}\` after cutover to delete the old runtime, or \`${abortCmd}\` to restore ${from}.${options.command ? ` Then run \`${options.command}\` again.` : ""}`;
  const destroyHint =
    options.forDestroy === true
      ? ` If the server no longer exists or cannot be reached, remove \`gameServer.migration\` from ${planFile(plan as DeployPlan)} and run \`${options.command ?? `opscrew destroy${flags}`}\` again.`
      : "";
  return {
    migration,
    message: `A game-server runtime migration for ${plan.app.name} (${from} to ${to}, step "${migration.step}", id ${migration.id}) is in progress, so OpsCrew cannot ${action} until it is finished or aborted with \`${migrateCmd}\`, \`${finishCmd}\`, or \`${abortCmd}\`. ${NOTHING_CHANGED}`,
    hint: `${baseHint}${destroyHint}`,
  };
}

/**
 * Refuses with `PHASE_PRECONDITION` before any change while `plan.gameServer.migration` is
 * recorded (FR-9270, plan.md D10). Returns immediately when no migration is recorded.
 */
export function requireNoGameMigration(
  plan: Pick<DeployPlan, "app" | "gameServer"> & { environment?: DeployPlan["environment"] },
  command: string,
  options: { flags?: string; forDestroy?: boolean } = {},
): void {
  const notice = gameMigrationInProgress(plan, { ...options, command });
  if (notice === undefined) return;
  throw new OpsCrewError("PHASE_PRECONDITION", notice.message, { hint: notice.hint });
}

// ---------------------------------------------------------------------------------------------
// Issue #632: refuse applying an unmigrated Docker -> bare-metal LinuxGSM switch outside
// `opscrew game migrate` (works without `.opscrew` state, and fails closed when unknown).

const CONTAINER_DEPLOY_RE =
  /\bdocker[\s-]+compose\b|\bdocker\s+stack\b|\bdocker\s+run\b|\bportainer\b|\/api\/stacks\b|\bAPP_IMAGE\b/i;
const APP_CONTAINER_DEPLOY_RE =
  /\bexport\s+APP_IMAGE=|printf\s+'APP_IMAGE=|\bdocker[\s-]+compose\s+pull\b|\bdocker\s+stack\b|\bportainer\b|\/api\/stacks\b/i;

async function readRepoFile(
  root: string,
  relPath: string,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<{ text: string; source: "git" | "disk" } | undefined> {
  if (runner !== undefined) {
    try {
      const res = await runner.run("git", ["show", `HEAD:${relPath}`], { cwd: root });
      if (res.exitCode === 0 && res.stdout.length > 0) {
        return { text: res.stdout, source: "git" };
      }
    } catch {
      // Not a git checkout or git is unavailable; fall back to disk.
    }
  }
  const disk = await readTextIfExists(join(root, relPath));
  return disk !== undefined ? { text: disk, source: "disk" } : undefined;
}

function classifyComposeRuntime(text: string): "docker" | "linuxgsm" | "unknown" {
  try {
    const parsed = parseYaml(text) as { services?: Record<string, unknown> } | null;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.services !== null &&
      typeof parsed.services === "object" &&
      "app" in parsed.services
    ) {
      return "docker";
    }
    if (text.includes("LinuxGSM runs under systemd")) {
      return "linuxgsm";
    }
  } catch {
    // Unparseable compose: treat as unknown (fail closed).
  }
  return "unknown";
}

async function classifyWorkflowRuntime(
  root: string,
  plan: DeployPlan,
  workflowText: string,
  source: "git" | "disk",
  composeKind: "docker" | "linuxgsm" | "unknown",
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<"docker" | "linuxgsm" | "unknown"> {
  const parts = [workflowText];
  const stepScripts = workflowStepPaths(plan, workflowText).filter((p) => p.endsWith(".sh"));
  for (const scriptPath of stepScripts) {
    const file =
      source === "git"
        ? await readRepoFile(root, scriptPath, runner)
        : await readTextIfExists(join(root, scriptPath)).then((text) =>
            text === undefined ? undefined : { text, source: "disk" as const },
          );
    if (file === undefined) return "unknown";
    parts.push(file.text);
  }
  const combined = parts.join("\n");
  const nativeMarker = `opscrew-gamesrv-${plan.app.name}.service`;
  const hasNative = combined.includes(nativeMarker);
  const hasContainer = CONTAINER_DEPLOY_RE.test(combined);
  if (hasNative && !hasContainer) return "linuxgsm";
  if (hasNative && !APP_CONTAINER_DEPLOY_RE.test(combined) && composeKind === "linuxgsm") {
    return "linuxgsm";
  }
  if (hasContainer && !hasNative) return "docker";
  return "unknown";
}

/**
 * Determines the currently deployed runtime of an existing game deployment without relying on
 * `.opscrew/` local state:
 * - When `plan.deployment.gameRuntime` is present (0.2.18+), trusts it ALONE without looking at
 *   `HEAD` or repo files (so a stale `HEAD` after `--finish` can never trick the guard, and an
 *   always-native or always-Docker game with uncommitted record updates is never locked out).
 * - When `plan.deployment.gameRuntime` is absent (0.2.17 or older):
 *   - `targetRuntime`: `asLastProvisioned(plan)`, a `HEAD` plan on `targetRuntime` whose own
 *     `provisionedPlanSha256` matches `HEAD` (`asLastProvisioned(headPlan)` — never compared with
 *     the working copy's record), or committed deploy files confirming `targetRuntime`.
 *   - `otherRuntime`: `HEAD` plan is on the other runtime, or committed workflow/Compose deploys
 *     the other runtime.
 *   - `"unknown"`: cannot be confirmed (for native targets, the guard fails closed; for Docker
 *     targets, an always-Docker game passes without false positives).
 */
export async function detectDeployedGameRuntime(
  root: string,
  plan: DeployPlan,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<"linuxgsm" | "docker" | "unknown"> {
  // 1. Authoritative record written by `provision`, `game migrate`, `--finish`, and `--abort`:
  //    trust it alone and never look at `HEAD` or stale repo files (issue #632 re-review finding 1).
  if (plan.deployment.gameRuntime !== undefined) {
    return plan.deployment.gameRuntime;
  }

  const targetRuntime: GameServerRuntime = gameServerRuntimeOf(plan);
  const otherRuntime: GameServerRuntime = targetRuntime === "linuxgsm" ? "docker" : "linuxgsm";

  // 2. Cryptographic proof in plan.yaml itself (for pre-0.2.18 plans without `gameRuntime`):
  //    the last finished provision applied this exact plan.
  if (asLastProvisioned(plan)) return targetRuntime;

  // 3. Fallback for pre-0.2.18 plans (no `deployment.gameRuntime`): check git HEAD's plan.yaml.
  //    Count a `HEAD` on `targetRuntime` ONLY when `asLastProvisioned` holds for HEAD's own plan
  //    (without comparing against the working copy's record), so committing an unmigrated switch
  //    cannot bypass the guard while 0.2.17 owners who edited or re-provisioned stay unblocked.
  const relPlan = planFile(plan);
  let headProvisionedTarget = false;
  if (runner !== undefined) {
    try {
      const headRes = await runner.run("git", ["show", `HEAD:${relPlan}`], { cwd: root });
      if (headRes.exitCode === 0) {
        const rawHead = parseYaml(headRes.stdout) as {
          gameServer?: { runtime?: unknown };
        } | null;
        if (rawHead !== null && typeof rawHead === "object") {
          const headRuntime: GameServerRuntime =
            rawHead.gameServer?.runtime === "linuxgsm" ? "linuxgsm" : "docker";
          const parsedHead = DeployPlanSchema.safeParse(rawHead);
          const headIsProvisioned = parsedHead.success && asLastProvisioned(parsedHead.data);
          if (headRuntime === otherRuntime) {
            // Towards Docker, a 0.2.17 game whose merged switch is being set back still has an
            // unprovisioned native `HEAD` until that revert is merged: only count a native `HEAD`
            // when `asLastProvisioned(headPlan)` proves it was provisioned; otherwise check the
            // committed Compose/workflow files. Towards native, keep failing closed on Docker `HEAD`.
            if (targetRuntime === "linuxgsm" || headIsProvisioned) {
              return otherRuntime;
            }
          } else if (headIsProvisioned) {
            headProvisionedTarget = true;
          }
        }
      }
    } catch {
      // Git unavailable or not a git checkout; continue to committed deploy files.
    }
  }

  // 4. Inspect committed (or on-disk) Compose and deploy workflow.
  const composeRel = `${runtimeDir(plan)}/compose.yaml`;
  const composeFile = await readRepoFile(root, composeRel, runner);
  const composeKind =
    composeFile === undefined ? "unknown" : classifyComposeRuntime(composeFile.text);
  if (composeKind === otherRuntime) return otherRuntime;

  const workflowFile = await readRepoFile(root, plan.cicd.workflowPath, runner);
  const workflowKind =
    workflowFile === undefined
      ? "unknown"
      : await classifyWorkflowRuntime(
          root,
          plan,
          workflowFile.text,
          workflowFile.source,
          composeKind,
          runner,
        );
  if (workflowKind === otherRuntime) return otherRuntime;

  // 5. Require positive proof that the deployed app is already on `targetRuntime`.
  if (workflowKind === targetRuntime) return targetRuntime;
  if (headProvisionedTarget) return targetRuntime;
  if (composeKind === targetRuntime) return targetRuntime;

  return "unknown";
}

async function isSwitchCommittedInHead(
  root: string,
  plan: DeployPlan,
  targetRuntime: GameServerRuntime,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<boolean> {
  if (runner === undefined) return false;
  try {
    const headRes = await runner.run("git", ["show", `HEAD:${planFile(plan)}`], { cwd: root });
    if (headRes.exitCode !== 0) return false;
    const rawHead = parseYaml(headRes.stdout) as {
      gameServer?: { runtime?: unknown };
    } | null;
    if (rawHead === null || typeof rawHead !== "object") return false;
    const headRuntime: GameServerRuntime =
      rawHead.gameServer?.runtime === "linuxgsm" ? "linuxgsm" : "docker";
    return headRuntime === targetRuntime;
  } catch {
    return false;
  }
}

function guardRuntimeName(runtime: GameServerRuntime): string {
  return runtime === "linuxgsm" ? "bare-metal LinuxGSM" : "Docker";
}

/**
 * Refuses (`PHASE_PRECONDITION`, before any change) when `plan` has an existing game deployment
 * (`hasDeployment(plan)`) and switches `gameServer.runtime` between Docker and bare-metal LinuxGSM
 * outside `opscrew game migrate`.
 *
 * Works on a computer without `.opscrew/` state. For a native target, fails closed when the
 * deployed runtime cannot be determined; for a Docker target, refuses whenever the deployed game
 * is confirmed to run bare-metal LinuxGSM while letting always-Docker games pass unchanged.
 * Guarantees two game servers never run together on the same ports (issue #632).
 */
export async function requireNoUnmigratedRuntimeSwitch(
  deps: Pick<PhaseDeps, "paths"> & { runner?: Pick<PhaseDeps["runner"], "run"> | undefined },
  plan: DeployPlan,
  command: string,
  options: { flags?: string } = {},
): Promise<void> {
  if (hasGameMigration(plan)) {
    requireNoGameMigration(plan, command, options);
    return;
  }
  if (!hasDeployment(plan)) return;
  if (plan.gameServer === undefined) return;

  const targetRuntime: GameServerRuntime = gameServerRuntimeOf(plan);
  const deployed = await detectDeployedGameRuntime(deps.paths.root, plan, deps.runner);
  if (deployed === targetRuntime) return;
  if (targetRuntime === "docker" && deployed === "unknown") return;

  const flags = migrationFlags(plan, options);
  const migrateCmd = `${MIGRATE_COMMAND}${flags}`;
  const file = planFile(plan);
  const switchCommitted = await isSwitchCommittedInHead(
    deps.paths.root,
    plan,
    targetRuntime,
    deps.runner,
  );

  if (deployed !== "unknown") {
    const fromLabel = guardRuntimeName(deployed);
    const toLabel = guardRuntimeName(targetRuntime);
    const alreadyRunning = targetRuntime === "linuxgsm" ? "bare-metal LinuxGSM" : "in Docker";
    const hint = switchCommitted
      ? `The runtime switch is already committed in ${file}, so \`${migrateCmd}\` cannot read the old ${fromLabel} settings from the deploy branch. Set \`game.runtime: ${deployed}\` back in opscrew/declared.yaml, run \`opscrew design${flags}\`, and merge that first. Then switch \`game.runtime\` to \`${targetRuntime}\`, run \`opscrew design${flags}\`, and run \`${migrateCmd}\` before merging. If ${plan.app.name} already runs ${alreadyRunning} after a finished migration, commit ${file} or run \`git pull\` first.`
      : `Run \`${migrateCmd}\` to move the game safely from ${fromLabel} to ${toLabel}, or set game.runtime back to ${deployed} in opscrew/declared.yaml and run \`opscrew design${flags}\`. If ${plan.app.name} already runs ${alreadyRunning} after a finished migration, commit ${file} or run \`git pull\` first.`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${file} switches ${plan.app.name} from ${fromLabel} to ${toLabel}, so OpsCrew refuses to run ${command}: applying it outside \`${migrateCmd}\` would run both game servers together on the same ports. ${NOTHING_CHANGED}`,
      { hint },
    );
  }

  const unknownHint = switchCommitted
    ? `If ${plan.app.name} currently runs in Docker and you already committed the switch in ${file}, set \`game.runtime: docker\` back in opscrew/declared.yaml, run \`opscrew design${flags}\`, merge that, then switch \`game.runtime\` back to \`linuxgsm\`, run \`opscrew design${flags}\`, and run \`${migrateCmd}\` before merging. If it already runs bare-metal LinuxGSM, commit ${file} or run \`git pull\` to pull the merged deploy setup (${plan.cicd.workflowPath}).`
    : `If ${plan.app.name} currently runs in Docker, move it with \`${migrateCmd}\`. If it already runs bare-metal LinuxGSM, commit ${file} or run \`git pull\` to pull the merged deploy setup (${plan.cicd.workflowPath}).`;

  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${file} asks for bare-metal LinuxGSM on an existing deployment (${plan.app.name}), but OpsCrew cannot confirm from ${file}'s deployment record or committed deploy files that the deployed game already runs bare-metal LinuxGSM rather than Docker. OpsCrew refuses to run ${command} so two game servers never run together. ${NOTHING_CHANGED}`,
    { hint: unknownHint },
  );
}
