/** The signed releases (feature 123) as steps of `opscrew provision` and `opscrew destroy`. */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type HostPlan,
  planSignedReleasesRemoval,
  readSignedReleases,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES, signedRunPath } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import type { PlanToCome } from "../../provision/types";
import { trackedFiles } from "../../shared/github";
import { endSignedReleases, type SignedReleasesInput, type SignedReleasesOutcome } from "./setup";

/** What `--plan-only` says of them: the server and the keys are looked at by the run that applies. */
export function signedReleasesFollow(plan: DeployPlan): PlanToCome | undefined {
  if (plan.environment?.signedReleases !== undefined) {
    return {
      plan: "the host plan of the signed releases",
      when: "if something of them changed",
      why: "The host plan that lets the app's server release what you sign follows last, if something of it changed: it needs a server without a runner and without a key the Git host had, and a test signature with your key.",
    };
  }
  if (plan.deployment.signedReleases === undefined) return undefined;
  return {
    plan: "the host plan that ends the signed releases",
    why: "The run that applies this first asks for the host plan that takes the signed releases off the app's server.",
  };
}

/**
 * Ends the signed releases of a plan that no longer has them, before anything else of the server changes.
 * A server that doesn't answer doesn't stop the run, which may be there to make another one.
 * @throws OpsCrewError `APPROVAL_REFUSED`; nothing was changed.
 */
export async function endSignedReleasesFirst(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: SignedReleasesInput,
): Promise<SignedReleasesOutcome> {
  try {
    return await endSignedReleases(deps, plan, input);
  } catch (error) {
    if (!(error instanceof OpsCrewError) || error.code === "APPROVAL_REFUSED") throw error;
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew couldn't take the signed releases off the app's server: ${error.message} If that server still runs, it goes on releasing what its keys sign. The next \`opscrew provision\` tries again.`,
      ),
    );
    return { plan };
  }
}

/**
 * The teardown of an app with signed releases: they go first, so that no release starts the app again
 * while it is removed.
 */
export async function withSignedReleasesRemoved(
  plan: DeployPlan,
  teardown: HostPlan,
  remote: RemoteExec,
): Promise<HostPlan> {
  if (plan.deployment.signedReleases === undefined) return teardown;
  const look = await readSignedReleases(remote, plan.app.name, { rootImage: IMAGES.caddy.ref });
  const { steps } = planSignedReleasesRemoval(plan.app.name, look);
  return { ...teardown, steps: [...steps, ...teardown.steps] };
}

/** Deletes the script of the signed releases in this checkout when `plan` has none any more. */
export async function removeSignedScript(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  if (plan.environment?.signedReleases !== undefined) return [];
  const path = signedRunPath(plan);
  if ((await trackedFiles(deps, [path])).length === 0) return [];
  await rm(join(deps.paths.root, path), { force: true });
  return [path];
}
