/**
 * No promotion into or out of the user's Kubernetes cluster (feature 111): its deploy workflow
 * builds the branch's own image, and nothing reads there which release another environment may
 * take. Refused where the plan or the environment is made, so no half-made environment is left.
 */
import { listText, OpsCrewError, type ProjectPaths } from "@opscrew/core";
import { type DeployPlan, environmentsOf, readArtifact } from "@opscrew/plan-schema";
import { environmentPaths } from "./paths";

/** What to do instead: with `opscrew env add`, or for an environment that is there. */
const ownBranch = (environment: string) =>
  `Give ${environment} a branch of its own, which deploys it on each push: \`--from main --branch <branch>\` with \`opscrew env add\`, or \`opscrew env set ${environment} --from main --branch <branch>\` once it is there.`;

/** Stops an environment in the user's cluster that would take the releases `source` runs. */
export function refuseClusterPromotion(environment: string, source: string): never {
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't deploy ${environment} with ${source}'s releases: ${environment} is in your Kubernetes cluster, whose deploy workflow promotes no image. Nothing was changed.`,
    {
      hint: `${ownBranch(environment)} To deploy one image that is already built, run \`opscrew provision --env ${environment} --image <repository>@sha256:<digest>\` once it has its plan.`,
    },
  );
}

/** Stops `environment` taking the releases of `source`, when `source` is in the user's cluster. */
export function requireNoClusterSource(
  sourcePlan: Pick<DeployPlan, "target">,
  environment: string,
  source: string,
): void {
  if (sourcePlan.target.provider !== "kubernetes") return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't deploy ${environment} with ${source}'s releases: ${source} is in your Kubernetes cluster, and OpsCrew promotes no release from there. Nothing was changed.`,
    {
      hint: ownBranch(environment),
    },
  );
}

/** The app's environments whose plans take their releases from the environment `name`. */
export async function promotedFrom(paths: ProjectPaths, name: string): Promise<string[]> {
  const found: string[] = [];
  for (const other of await environmentsOf(paths.root, paths.app)) {
    if (other === name) continue;
    const plan = await readArtifact("plan", environmentPaths(paths, other).files.plan);
    const source = plan.environment?.deploySource;
    if (source?.from === "promote" && source.source === name) found.push(other);
  }
  return found;
}

/** Stops a design that puts the environment in the user's cluster while others are promoted from it. */
export async function requireNoneFromCluster(paths: ProjectPaths): Promise<void> {
  const name = paths.environment;
  const others = await promotedFrom(paths, name);
  if (others.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${listText(others)} ${others.length === 1 ? "is" : "are"} promoted from ${name}, and OpsCrew promotes no release from your Kubernetes cluster. Nothing was written.`,
    {
      hint: `Give ${others.length === 1 ? "it" : "each"} a branch of its own first (\`opscrew env set ${others[0]} --from main --branch <branch>\`), then run \`opscrew design\` for ${name} again.`,
    },
  );
}
