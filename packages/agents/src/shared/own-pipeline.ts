/**
 * Whether a pipeline's file deploys an environment itself. Most Git hosts run one file for each
 * environment, so a file that is there deploys it; where one file holds or includes the others'
 * (`rootFile` of `PIPELINES`), it may stay without this environment's own deploy (feature 123).
 */
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { PIPELINES, parseMarker } from "@opscrew/iac-templates";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import { parseAllDocuments } from "yaml";

/** The jobs and steps called `name` in a parsed pipeline: by their key, or by their `name`. */
function jobsNamed(node: unknown, name: string): unknown[] {
  if (typeof node !== "object" || node === null) return [];
  const own = (node as { name?: unknown }).name === name ? [node] : [];
  return [
    ...own,
    ...Object.entries(node).flatMap(([key, value]) =>
      key === name ? [value] : jobsNamed(value, name),
    ),
  ];
}

const byOpsCrew = (part: string) => /opscrew/i.test(part);

/**
 * Whether `text`, the file at `plan`'s `cicd.workflowPath`, has a deploy of `plan`'s environment that
 * OpsCrew wrote. Where the Git host's pipeline has a deploy job of a known name, only this
 * environment's own job counts: the same file can hold or include another environment's, and the
 * user's own. Nobody can say which jobs a file that can't be parsed has, so that one counts.
 */
export function deploysEnvironment(plan: DeployPlan, text: string): boolean {
  if (!byOpsCrew(text)) return false;
  const job = PIPELINES[plan.cicd.provider].deployJob?.name(plan);
  if (job === undefined) return true;
  // GitLab's file has its inputs in a YAML document of their own.
  const documents = parseAllDocuments(text, { logLevel: "error" });
  if (!Array.isArray(documents) || documents.some(({ errors }) => errors.length > 0)) return true;
  return documents
    .flatMap((document) => jobsNamed(document.toJS(), job))
    .some((part) => byOpsCrew(JSON.stringify(part) ?? ""));
}

/** Whether `plan`'s pipeline file is the one its Git host runs for the whole repository. */
export const inRootFile = ({ cicd }: Pick<DeployPlan, "cicd">): boolean =>
  PIPELINES[cicd.provider].rootFile?.().path === cicd.workflowPath;

/**
 * Whether the user releases `plan`'s environment, and `text`, the file at its pipeline path, doesn't
 * deploy it: what stays of the repository's one pipeline file ({@link inRootFile}), or, where a Git
 * host runs a single file, the user's own, with nothing of OpsCrew's in it.
 */
export const onlyOthersPipelines = (plan: DeployPlan, text: string): boolean =>
  releasedByUser(plan) &&
  ((inRootFile(plan) && !deploysEnvironment(plan, text)) ||
    (PIPELINES[plan.cicd.provider].singleFile && !byOpsCrew(text)));

/**
 * `files` as they are written for `plan`: without what stays of the repository's one pipeline file
 * where the one in `root` is the user's own, which OpsCrew neither wrote nor deploys through.
 */
export async function withoutUsersRootFile<T extends { path: string }>(
  root: string,
  plan: DeployPlan,
  files: readonly T[],
): Promise<T[]> {
  const { workflowPath } = plan.cicd;
  if (!releasedByUser(plan) || !inRootFile(plan)) return [...files];
  const text = await readTextIfExists(join(root, workflowPath));
  if (text === undefined || parseMarker(text) !== undefined || deploysEnvironment(plan, text)) {
    return [...files];
  }
  return files.filter(({ path }) => path !== workflowPath);
}
