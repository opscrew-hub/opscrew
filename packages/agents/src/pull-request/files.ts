/** Which of a deployment's files a path is, for the titles and texts of OpsCrew's pull requests. */
import { posix } from "node:path";
import {
  CHECK_WORKFLOW_FILE,
  k8sManifestDir,
  OUTSIDE_CHECK_WORKFLOW_FILE,
  previewWorkflowPath,
} from "@opscrew/iac-templates";
import { CICD_HOSTS, type DeployPlan, isKubernetesTarget } from "@opscrew/plan-schema";
import { planFile } from "../runners/words";
import { SOPS_CONFIG_PATH } from "../secrets";

/** The scheduled check's workflow, one per repository. */
const CHECK_WORKFLOW_PATH = `.github/workflows/${CHECK_WORKFLOW_FILE}`;

/** What it runs, one folder per repository too. */
const CHECK_FOLDER = "opscrew/check/";

/** The outside check's workflow: one per repository, which every app of it at home shares. */
export const OUTSIDE_CHECK_WORKFLOW_PATH = `.github/workflows/${OUTSIDE_CHECK_WORKFLOW_FILE}`;

/** What a file of a deployment is; `other` is one OpsCrew doesn't write. */
export type FileKind =
  | "infrastructure"
  | "scheduled-check"
  | "outside-check"
  | "pipeline"
  | "manifests"
  | "recovery-copy"
  | "recovery-keys"
  | "plan"
  | "records"
  | "reports"
  | "runtime"
  | "other";

/** A title's words for a change of one kind of file alone; `other` has none. */
export const FILE_PHRASES: Readonly<Partial<Record<FileKind, string>>> = {
  infrastructure: "the infrastructure code",
  "scheduled-check": "the scheduled check",
  "outside-check": "the outside check",
  pipeline: "the deploy workflow",
  manifests: "the Kubernetes manifests",
  "recovery-copy": "the recovery copy",
  "recovery-keys": "the recovery copy's keys",
  plan: "the deployment plan",
  records: "OpsCrew's records",
  reports: "the runbook and reports",
  runtime: "the runtime",
};

/** OpsCrew's own workflows of `plan`: the deploy (or preview) workflow and the scheduled check. */
export const ownWorkflows = (plan: DeployPlan): string[] => [
  plan.cicd.workflowPath,
  previewWorkflowPath(plan),
  CHECK_WORKFLOW_PATH,
];

/**
 * True when `path` is one of the repository files written for the encrypted recovery copy
 * (`copy`, `opscrew/.sops.yaml`, or `.gitattributes`). Reused by {@link fileKind} and
 * `values/redeploy.ts` so both agree on what counts as a recovery-copy-only change.
 */
export function isRecoveryCopyPath(path: string, copy: string): boolean {
  return path === copy || path === SOPS_CONFIG_PATH || path === ".gitattributes";
}

/** The files with OpsCrew's records beside a plan: what it found, was told and rotated. */
const RECORD_FILES = [
  "architecture.json",
  "requirements.yaml",
  "declared.yaml",
  "credentials.yaml",
];

/** Any app's or environment's recovery copy. */
export const isAnyRecoveryCopy = (path: string): boolean =>
  /^opscrew\/(?:.*\/)?secrets\.sops\.json$/.test(path);

/** The folders each Git host's pipeline files of every app and environment are in. */
const PIPELINE_FOLDERS = [
  ...new Set(
    Object.values(CICD_HOSTS).map(({ workflowPath }) => posix.dirname(workflowPath(["any"]))),
  ),
].filter((folder) => folder !== ".");

/**
 * Whether `path` is a file OpsCrew sets a repository up with outside its own folder: an app's or
 * environment's pipeline, on `plan`'s Git host or one it left, or Dependabot's configuration.
 */
function isSetupFile(plan: DeployPlan, path: string): boolean {
  if (/^\.github\/dependabot\.ya?ml$/.test(path)) return true;
  // The first app's prod may have the one file its host starts from.
  if (path === CICD_HOSTS[plan.cicd.provider].workflowPath([])) return true;
  return (
    PIPELINE_FOLDERS.includes(posix.dirname(path)) &&
    /^opscrew-[\w.-]+\.ya?ml$/.test(posix.basename(path))
  );
}

/** What the file at `path` is in `plan`'s deployment, whose recovery copy is at `copy`. */
export function fileKind(plan: DeployPlan, copy: string, path: string): FileKind {
  const file = planFile(plan);
  if (path.startsWith("opscrew/infra/") || path.startsWith(`${posix.dirname(plan.infra.dir)}/`)) {
    return "infrastructure";
  }
  if (path === CHECK_WORKFLOW_PATH || path.startsWith(CHECK_FOLDER)) return "scheduled-check";
  if (path === OUTSIDE_CHECK_WORKFLOW_PATH) return "outside-check";
  if (ownWorkflows(plan).includes(path)) return "pipeline";
  if (isKubernetesTarget(plan.target) && path.startsWith(`${k8sManifestDir(plan)}/`)) {
    return "manifests";
  }
  if (path === copy || isAnyRecoveryCopy(path)) return "recovery-copy";
  if (isRecoveryCopyPath(path, copy)) return "recovery-keys";
  if (path === file || /^opscrew\/(?:.*\/)?plan\.yaml$/.test(path)) return "plan";
  if (path.startsWith("opscrew/") && RECORD_FILES.includes(posix.basename(path))) return "records";
  if (path.startsWith("opscrew/") && path.endsWith(".md")) return "reports";
  if (path.startsWith("opscrew/")) return "runtime";
  return isSetupFile(plan, path) ? "pipeline" : "other";
}
