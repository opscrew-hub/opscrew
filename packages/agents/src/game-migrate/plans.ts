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
  gameServerAgentOf,
  readArtifact,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { MIGRATE_COMMAND, refused } from "./texts";

/**
 * Plan fields that legitimately change when switching `gameServer.runtime` between `"docker"` and
 * `"linuxgsm"` via `opscrew design` (plan.md D1). Every other field in the plan MUST remain equal
 * between the source plan on GitHub's deploy branch and the destination plan in the working copy;
 * memory, ports, target sizing, services, and `gameServer.agent.allowedActions` wait for
 * `opscrew provision` after `--finish`.
 */
export const RUNTIME_FIELDS = [
  "gameServer",
  "deploy.strategy",
  "deploy.reason",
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
 * FR-9210). Never mutates GitHub or the working copy.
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
    throw refused(
      `${input.planRelPath} on the deploy branch "${input.branch}" is not a valid OpsCrew plan (${where}: ${issue?.message ?? "invalid"}).`,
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

/**
 * Returns every plan field path that changed between `source` and `destination` outside
 * `runtimeFields` (default {@link RUNTIME_FIELDS}), plus `gameServer.agent.allowedActions` when
 * both plans enable the game agent and their action sets differ (plan.md D1: "Memory, ports and
 * actions wait for a provision after the finish").
 */
export function nonRuntimePlanDiff(
  source: DeployPlan,
  destination: DeployPlan,
  runtimeFields: readonly string[] = RUNTIME_FIELDS,
): string[] {
  const strippedSource = stripRuntimeFields(source, runtimeFields);
  const strippedDest = stripRuntimeFields(destination, runtimeFields);
  const diffs = diffObjectPaths(strippedSource, strippedDest);

  const srcAgent = gameServerAgentOf(source);
  const dstAgent = gameServerAgentOf(destination);
  if (srcAgent !== undefined && dstAgent !== undefined) {
    const srcActions = [...srcAgent.allowedActions].sort();
    const dstActions = [...dstAgent.allowedActions].sort();
    if (
      srcActions.length !== dstActions.length ||
      srcActions.some((action, i) => action !== dstActions[i])
    ) {
      diffs.push("gameServer.agent.allowedActions");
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
