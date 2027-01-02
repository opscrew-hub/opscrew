/** The environment a command of feature 123 works on: one its user releases, and the way to its server. */
import { type DeployPlan, readArtifact, releasedByUser } from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoRetarget } from "../snapshot/run";
import { type Run, refuse } from "./follow";
import {
  type ReleasedVersions,
  type ReleaseFacts,
  releaseFacts,
  releaseServer,
  requireReleaseServer,
} from "./server";

/** A {@link Run} before it reached the server. */
export type ReleasedEnvironment = Omit<Run, "server"> & {
  /** `opscrew env set` for this environment, with the app's flag when it needs one. */
  envSet: string;
};

/**
 * The environment of `deps`, which its user releases.
 * @throws OpsCrewError `PHASE_PRECONDITION` for one a pipeline deploys, or that moves.
 */
export async function releasedEnvironment(
  deps: PhaseDeps,
  what: string,
): Promise<ReleasedEnvironment> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const { environment } = deps.paths;
  const flags = await commandFlags(deps.paths.root, environment, deps.paths.app);
  const envSet = `opscrew env set ${environment}${await appFlag(deps.paths.root, deps.paths.app)}`;
  if (!releasedByUser(plan)) {
    throw refuse(
      `A pipeline deploys ${environment}, so there is nothing to release from this computer.`,
      `Push to ${plan.cicd.branch} to deploy. To release from your own computer instead, run \`${envSet} --runner none --secrets server\`.`,
    );
  }
  requireNoRetarget({ plan }, what);
  return { deps, plan, environment, flags, envSet };
}

/** Connects, and stops for a server no start can work on. */
export async function openRun(
  environment: ReleasedEnvironment,
): Promise<{ run: Run; facts: ReleaseFacts }> {
  const { envSet, ...rest } = environment;
  const run: Run = { ...rest, server: await releaseServer(rest.deps, rest.plan) };
  const facts = await releaseFacts(run.server, run.plan);
  requireReleaseServer(facts, run.plan, run.flags, envSet);
  return { run, facts };
}

/** What a start without a build needs. @throws OpsCrewError unless a release started what runs. */
export function requireReleased(
  run: Pick<Run, "environment" | "flags">,
  { files, running }: ReleasedVersions,
  /** What the command would do, as `start the running version again`. */
  what: string,
): { files: { commit: string; scriptSha256: string }; running: string } {
  if (files !== undefined && running !== undefined) return { files, running };
  throw refuse(
    `No release from your computer started the version that ${run.environment} runs, so its server has no deployment files to ${what} with.`,
    `Run \`opscrew release${run.flags}\` first.`,
  );
}

/** The committed plan's own words for what a deploy runs besides the app; none without a command. */
export const releaseCommandLine = (plan: Pick<DeployPlan, "app">): string[] =>
  plan.app.releaseCommand === undefined
    ? []
    : [`The release command runs again, as with each deploy: ${plan.app.releaseCommand}`];
