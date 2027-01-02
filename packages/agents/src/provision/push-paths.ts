/**
 * Whether a push starts the deploy workflow, by its `on.push.paths` filter and GitHub's rules
 * (https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions#onpushpull_requestpull_request_targetpathspaths-ignore):
 * a file counts when the last pattern it matches is not a `!` one, and the push starts the run
 * when one file counts.
 */
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { CICD_HOSTS, type DeployPlan } from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";

/** A `paths` pattern as a regular expression: `**` any path, `*` and `?` within one name. */
function pathPattern(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (glob.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      source += ".*";
      i += 1;
    } else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/**
 * Whether a push that changes `changed` (repository paths) starts a workflow whose
 * `on.push.paths` are `paths`; without `paths`, every push does.
 */
export function pushStartsRun(
  paths: readonly string[] | undefined,
  changed: readonly string[],
): boolean {
  if (paths === undefined) return true;
  const patterns = paths.map((path) => ({
    exclude: path.startsWith("!"),
    test: pathPattern(path.replace(/^!/, "")),
  }));
  return changed.some((file) => {
    let counts = false;
    for (const pattern of patterns) {
      if (pattern.test.test(file)) counts = !pattern.exclude;
    }
    return counts;
  });
}

/**
 * The `on.push.paths` of the workflow at `path` in the repository at `root`, as written there;
 * `undefined` when the file is missing or unreadable as YAML, or has no such filter.
 */
export async function workflowPushPaths(root: string, path: string): Promise<string[] | undefined> {
  const text = await readTextIfExists(join(root, path));
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return undefined;
  }
  const paths = (parsed as { on?: { push?: { paths?: unknown } } } | null)?.on?.push?.paths;
  return Array.isArray(paths) && paths.every((p) => typeof p === "string") ? paths : undefined;
}

/**
 * True when merging a pull/merge request changing `changedPaths` will start a deploy automatically
 * under the merge-result workflow's `on.push.paths`.
 *
 * - Hosts without push path filters (`filtersPaths === false`) always deploy on merge.
 * - If `changedPaths` is unknown (for example an unfetched PR), returns `true` rather than
 *   claiming the workflow skips it.
 * - If the PR modifies `plan.cicd.workflowPath` itself, merging always starts a deploy because
 *   OpsCrew deploy workflows list themselves in `on.push.paths` (FR-12105).
 */
export function willMergeTriggerDeploy(input: {
  plan: Pick<DeployPlan, "cicd">;
  workflowPaths: readonly string[] | undefined;
  changedPaths: readonly string[] | undefined;
}): boolean {
  if (!CICD_HOSTS[input.plan.cicd.provider].filtersPaths) return true;
  if (input.changedPaths === undefined) return true;
  if (input.changedPaths.includes(input.plan.cicd.workflowPath)) return true;
  return pushStartsRun(input.workflowPaths, input.changedPaths);
}
