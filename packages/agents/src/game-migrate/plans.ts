/**
 * Loading and diffing the source (deploy branch on GitHub) and destination (working copy) plans
 * for a game runtime migration (feature 092, plan.md D1, spec FR-9210, FR-9212).
 */
import type { GitHubClient } from "@opscrew/connector-github";
import { toPosixRelative } from "@opscrew/core";
import { GAME_AGENT_SERVICE } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type GameServerWritableConfig,
  gameConfigRoot,
  gameServerAgentOf,
  gameServerRuntimeOf,
  normalizeGameRelativePath,
  readArtifact,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { withoutDockerRconCommands } from "./rcon-commands";
import { MIGRATE_COMMAND, refused } from "./texts";

/**
 * Plan fields that legitimately change when switching `gameServer.runtime` between `"docker"` and
 * `"linuxgsm"` via `opscrew design` (plan.md D1).
 *
 * Only the runtime-owned keys inside `gameServer` are listed here (`runtime`, `linuxgsm`,
 * `migration`, and the runtime-dependent agent paths/console); non-runtime agent settings
 * (`enabled`, `query`, `dataDir`, `allowedActions`, `backupLimits`, `updateLimits` limits,
 * `controls`, `rcon`, and `writableConfigs` grants) are diffed strictly so memory, ports, query,
 * backup limits, and actions wait for `opscrew provision` after `--finish`.
 */
export const RUNTIME_FIELDS = [
  "gameServer.runtime",
  "gameServer.linuxgsm",
  "gameServer.migration",
  "gameServer.agent.appDataPath",
  "gameServer.agent.console",
  "gameServer.agent.worldDir",
  "gameServer.agent.writableConfigs",
  "gameServer.agent.updateLimits.buildMarkerPath",
  "processes.workers",
  "deploy.strategy",
  "deploy.reason",
  "deploy.healthTimeoutSeconds",
  "deployment.gameRuntime",
  "app.build",
  "app.dockerfile",
  "app.capAdd",
  "codeChanges",
  "updatedAt",
  "cost.asOf",
] as const;

/** Minimal read-only GitHub interface needed to load the source plan from the deploy branch. */
export type GameMigrateGitHubReader = Pick<GitHubClient, "fileText">;

export interface LoadedMigrationPlans {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly planRelPath: string;
  readonly branch: string;
}

/** Reads and validates the destination plan from the working copy (`opscrew/plan.yaml`). */
export async function readDestinationPlan(planPath: string): Promise<DeployPlan> {
  return readArtifact("plan", planPath);
}

/**
 * Reads and validates the source plan committed on GitHub's deploy branch (`plan.cicd.branch`,
 * FR-9210). Never mutates GitHub or the working copy, and formats schema errors with path + code
 * only (never raw YAML values, Constitution IV).
 */
export async function readSourcePlanFromBranch(input: {
  readonly github: GameMigrateGitHubReader;
  readonly owner: string;
  readonly repo: string;
  readonly planRelPath: string;
  readonly branch: string;
}): Promise<DeployPlan> {
  const raw = await input.github.fileText(input.owner, input.repo, input.planRelPath, input.branch);
  if (raw === undefined) {
    throw refused(
      `OpsCrew could not find ${input.planRelPath} on the deploy branch "${input.branch}" in ${input.owner}/${input.repo}, so it cannot determine the currently deployed runtime.`,
      `Commit and push ${input.planRelPath} (or run \`opscrew provision\` first), then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }
  let decoded: unknown;
  try {
    decoded = parseYaml(raw);
  } catch {
    throw refused(
      `${input.planRelPath} on the deploy branch "${input.branch}" is not valid YAML, so it is not a valid OpsCrew plan.`,
      `Fix ${input.planRelPath} on "${input.branch}", then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }
  const parsed = DeployPlanSchema.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".") || "plan";
    const code = issue?.code ?? "invalid";
    throw refused(
      `${input.planRelPath} on the deploy branch "${input.branch}" is not a valid OpsCrew plan (${where}: ${code}).`,
      `Fix ${input.planRelPath} on "${input.branch}", then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }
  return parsed.data;
}

/**
 * Loads the destination plan from the working copy and the source plan from GitHub's deploy branch
 * (FR-9210).
 */
export async function loadMigrationPlans(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    readonly github: GameMigrateGitHubReader;
    readonly owner: string;
    readonly repo: string;
    readonly branch?: string | undefined;
  },
): Promise<LoadedMigrationPlans> {
  const destination = await readDestinationPlan(deps.paths.files.plan);
  const planRelPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const branch = input.branch ?? destination.cicd.branch;
  const source = await readSourcePlanFromBranch({
    github: input.github,
    owner: input.owner,
    repo: input.repo,
    planRelPath,
    branch,
  });
  return { source, destination, planRelPath, branch };
}

function deleteDotPath(target: Record<string, unknown>, dotPath: string): void {
  const segments = dotPath.split(".");
  let cursor: unknown = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (
      seg === undefined ||
      cursor === null ||
      typeof cursor !== "object" ||
      Array.isArray(cursor)
    ) {
      return;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  const leaf = segments[segments.length - 1];
  if (
    leaf !== undefined &&
    cursor !== null &&
    typeof cursor === "object" &&
    !Array.isArray(cursor)
  ) {
    delete (cursor as Record<string, unknown>)[leaf];
  }
}

/** Returns a deep clone of `plan` with every dot-path in `fields` removed. */
export function stripRuntimeFields(
  plan: DeployPlan,
  fields: readonly string[] = RUNTIME_FIELDS,
): Record<string, unknown> {
  const clone = structuredClone(plan) as unknown as Record<string, unknown>;
  for (const field of fields) {
    deleteDotPath(clone, field);
  }
  return clone;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Recursively compares two JSON-compatible values and returns sorted differing dot-paths. */
export function diffObjectPaths(a: unknown, b: unknown, prefix = ""): string[] {
  if (Object.is(a, b)) return [];
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [prefix || "(root)"];
    const diffs: string[] = [];
    for (let i = 0; i < a.length; i++) {
      diffs.push(...diffObjectPaths(a[i], b[i], prefix ? `${prefix}[${i}]` : `[${i}]`));
    }
    return diffs;
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const sorted = [...keys].sort();
    const diffs: string[] = [];
    for (const key of sorted) {
      const next = prefix ? `${prefix}.${key}` : key;
      const aHas = key in a && a[key] !== undefined;
      const bHas = key in b && b[key] !== undefined;
      if (!aHas && !bHas) continue;
      if (!aHas || !bHas) {
        diffs.push(next);
        continue;
      }
      diffs.push(...diffObjectPaths(a[key], b[key], next));
    }
    return diffs;
  }
  return [prefix || "(root)"];
}

/** Normalizes an agent-relative path to its home-relative path (`serverfiles/<p>` natively, `<p>` in Docker). */
export function canonicalAgentHomePath(
  rawPath: string | undefined,
  runtime: "docker" | "linuxgsm",
): string | undefined {
  if (rawPath === undefined) return undefined;
  const norm = normalizeGameRelativePath(rawPath);
  return runtime === "linuxgsm" ? `serverfiles/${norm}` : norm;
}

/**
 * Converts a canonical home-relative path (`serverfiles/<p>` or `<p>`) into a runtime-relative
 * path for `targetRuntime`, or returns `undefined` when the target runtime has no counterpart
 * (for example, a Docker path outside `serverfiles/` when moving to native LinuxGSM's data root).
 */
export function agentPathFromCanonicalHome(
  homePath: string,
  targetRuntime: "docker" | "linuxgsm",
): string | undefined {
  const norm = normalizeGameRelativePath(homePath);
  if (targetRuntime === "docker") return norm;
  if (!norm.startsWith("serverfiles/")) return undefined;
  const sub = norm.slice("serverfiles/".length);
  return sub.length > 0 ? sub : undefined;
}

/**
 * Rebases an agent data-root relative path (`worldDir`, `buildMarkerPath`) between `"docker"` and
 * `"linuxgsm"` via {@link canonicalAgentHomePath}, returning `undefined` when no counterpart
 * exists on `toRuntime`.
 */
export function rebaseAgentDataPath(
  rawPath: string,
  fromRuntime: "docker" | "linuxgsm",
  toRuntime: "docker" | "linuxgsm",
): string | undefined {
  if (fromRuntime === toRuntime) return rawPath;
  const homePath = canonicalAgentHomePath(rawPath, fromRuntime);
  return homePath === undefined ? undefined : agentPathFromCanonicalHome(homePath, toRuntime);
}

/**
 * Rebases one `writableConfigs` entry between `"docker"` and `"linuxgsm"` via
 * {@link canonicalAgentHomePath}, returning `undefined` when no counterpart exists on `toRuntime`
 * (such as a legacy `allowedKeys` Docker entry outside `serverfiles/`, which native legacy mode
 * cannot address under `serverfiles/`).
 */
export function rebaseWritableConfigEntry(
  entry: GameServerWritableConfig,
  fromRuntime: "docker" | "linuxgsm",
  toRuntime: "docker" | "linuxgsm",
): GameServerWritableConfig | undefined {
  if (fromRuntime === toRuntime) return entry;
  const homePath =
    gameConfigRoot(entry) === "home"
      ? normalizeGameRelativePath(entry.path)
      : (canonicalAgentHomePath(entry.path, fromRuntime) ?? entry.path);
  if (toRuntime === "docker") {
    if ("allowedKeys" in entry) {
      return { ...entry, path: homePath };
    }
    const { root: _root, ...rest } = entry;
    return { ...rest, path: homePath };
  }
  const dataPath = agentPathFromCanonicalHome(homePath, "linuxgsm");
  if (dataPath !== undefined) {
    if ("allowedKeys" in entry) {
      return { ...entry, path: dataPath };
    }
    const { root: _root, ...rest } = entry;
    return { ...rest, path: dataPath };
  }
  if ("allowedKeys" in entry) {
    return undefined;
  }
  return { ...entry, path: homePath, root: "home" };
}

/**
 * Normalizes a `writableConfigs` entry to a home-relative path so rebased grants compare equal. A
 * native entry with `root: home` is home-relative already, and Docker writes the same file without
 * `root`, so `root` itself is left out.
 */
function canonicalWritableConfig(
  entry: GameServerWritableConfig,
  runtime: "docker" | "linuxgsm",
): Record<string, unknown> {
  const homePath =
    gameConfigRoot(entry) === "home"
      ? normalizeGameRelativePath(entry.path)
      : (canonicalAgentHomePath(entry.path, runtime) ?? entry.path);
  if ("allowedKeys" in entry) {
    return {
      path: homePath,
      allowedKeys: [...entry.allowedKeys].sort(),
    };
  }
  const { root: _root, ...rest } = entry;
  return {
    ...rest,
    path: homePath,
  };
}

/**
 * True when `source` and `destination` differ in `app.healthCheck` ONLY by switching between
 * Docker's LinuxGSM container check (`kind: "linuxgsm"`) and bare-metal's `kind: "process"`
 * during a Docker <-> native LinuxGSM runtime switch (#650, #632). Every other `app.healthCheck`
 * change (`process` <-> `command`, `linuxgsm` <-> `command`, changing a command, etc.) stays
 * refused.
 */
function isLinuxGsmProcessHealthCheckSwitch(source: DeployPlan, destination: DeployPlan): boolean {
  if (gameServerRuntimeOf(source) === gameServerRuntimeOf(destination)) return false;
  const srcKind = source.app.healthCheck?.kind;
  const dstKind = destination.app.healthCheck?.kind;
  return (
    (srcKind === "linuxgsm" && dstKind === "process") ||
    (srcKind === "process" && dstKind === "linuxgsm")
  );
}

/**
 * Returns every plan field path that changed between `source` and `destination` outside
 * `runtimeFields` (default {@link RUNTIME_FIELDS}).
 *
 * Non-runtime agent fields (`query`, `dataDir`, `allowedActions`, `backupLimits`, `updateLimits`
 * limits, `controls`, `rcon`) are diffed strictly; `allowedActions` is compared as an unordered
 * set so re-ordering without changing permissions does not false-positive, and `writableConfigs`
 * is compared after rebasing `serverfiles/` vs `/data` so widening grants or keys is refused while
 * pure path rebasing is allowed. Switching `app.healthCheck` strictly between `linuxgsm` and
 * `process` as part of a Docker <-> native move is allowed; every other `app.healthCheck` change
 * is refused. A move to bare metal loses `rcon.commands` ({@link withoutDockerRconCommands}), which
 * is no other change.
 */
export function nonRuntimePlanDiff(
  source: DeployPlan,
  destination: DeployPlan,
  runtimeFields: readonly string[] = RUNTIME_FIELDS,
): string[] {
  const strippedSource = stripRuntimeFields(
    withoutDockerRconCommands(source, destination),
    runtimeFields,
  );
  const strippedDest = stripRuntimeFields(destination, runtimeFields);
  if (isLinuxGsmProcessHealthCheckSwitch(source, destination)) {
    deleteDotPath(strippedSource, "app.healthCheck");
    deleteDotPath(strippedDest, "app.healthCheck");
  }

  // Normalize `allowedActions` order before deep-diffing so order-only differences don't trigger,
  // while any added/removed action reports `gameServer.agent.allowedActions`.
  const normalizeActions = (root: Record<string, unknown>) => {
    const gs = root.gameServer;
    if (!isPlainRecord(gs) || !isPlainRecord(gs.agent)) return;
    if (Array.isArray(gs.agent.allowedActions)) {
      gs.agent.allowedActions = [...gs.agent.allowedActions].sort();
    }
  };
  normalizeActions(strippedSource);
  normalizeActions(strippedDest);

  const diffs = diffObjectPaths(strippedSource, strippedDest).map((path) =>
    path.startsWith("gameServer.agent.allowedActions[") ? "gameServer.agent.allowedActions" : path,
  );

  // Compare runtime-rebased agent paths (`worldDir`, `updateLimits.buildMarkerPath`, and
  // `writableConfigs`) canonically after rebasing `serverfiles/` vs `/data`: pure rebasing is
  // allowed, while pointing at a different world/marker/config or widening grants is refused.
  const srcAgent = gameServerAgentOf(source);
  const dstAgent = gameServerAgentOf(destination);
  if (srcAgent !== undefined && dstAgent !== undefined) {
    const srcRuntime = gameServerRuntimeOf(source);
    const dstRuntime = gameServerRuntimeOf(destination);
    if (
      runtimeFields.includes("gameServer.agent.worldDir") &&
      canonicalAgentHomePath(srcAgent.worldDir, srcRuntime) !==
        canonicalAgentHomePath(dstAgent.worldDir, dstRuntime)
    ) {
      diffs.push("gameServer.agent.worldDir");
    }
    if (
      runtimeFields.includes("gameServer.agent.updateLimits.buildMarkerPath") &&
      canonicalAgentHomePath(srcAgent.updateLimits?.buildMarkerPath, srcRuntime) !==
        canonicalAgentHomePath(dstAgent.updateLimits?.buildMarkerPath, dstRuntime)
    ) {
      diffs.push("gameServer.agent.updateLimits.buildMarkerPath");
    }
    if (runtimeFields.includes("gameServer.agent.writableConfigs")) {
      const srcConfigs = (srcAgent.writableConfigs ?? [])
        .map((c) => canonicalWritableConfig(c, srcRuntime))
        .sort((a, b) => String(a.path).localeCompare(String(b.path)));
      const dstConfigs = (dstAgent.writableConfigs ?? [])
        .map((c) => canonicalWritableConfig(c, dstRuntime))
        .sort((a, b) => String(a.path).localeCompare(String(b.path)));
      if (diffObjectPaths(srcConfigs, dstConfigs).length > 0) {
        diffs.push("gameServer.agent.writableConfigs");
      }
    }
  }

  return [...new Set(diffs)].sort();
}

/**
 * Lists the Docker Compose service names that mount `./game-data/<dataDir>` for a Docker game
 * plan (matching `@opscrew/iac-templates` Compose rendering and `game-migrate-hold.ts`).
 */
export function dockerServicesMountingGameData(plan: DeployPlan): string[] {
  const services: string[] = ["app"];
  for (const worker of plan.processes.workers) {
    if (worker.enabled && (worker.servers === undefined || worker.servers.includes(APP_SERVER))) {
      services.push(worker.name);
    }
  }
  const agent = gameServerAgentOf(plan);
  if (agent !== undefined) {
    const mountsData =
      agent.allowedActions.includes("config-edit") ||
      agent.allowedActions.includes("world-backup") ||
      agent.allowedActions.includes("game-update");
    if (mountsData) {
      services.push(GAME_AGENT_SERVICE);
    }
  }
  return services;
}
