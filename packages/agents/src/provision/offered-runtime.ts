import { OpsCrewError } from "@opscrew/core";
import { BUILDPACKS_OFFERS } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { nextOffered, offered, RUNTIME_NAMES } from "../design/runtime-version";
import { planFile } from "../runners/words";

/** An app's recorded version the pinned Buildpacks builder doesn't have, and the one to go to. */
interface DroppedRuntime {
  name: string;
  version: string;
  next: string;
}

/**
 * The runtime version `plan` builds with Buildpacks when the pinned builder doesn't offer it: a
 * new builder drops old releases. `undefined` when it offers it, for a language OpsCrew has no list
 * for (Node.js, Python), and for an environment that only runs images another one built.
 */
export function droppedRuntime(plan: DeployPlan): DroppedRuntime | undefined {
  const build = plan.app.build;
  if (build?.builder !== "buildpacks") return undefined;
  if (plan.environment?.deploySource.from === "promote") return undefined;
  const { language, version } = build.runtime;
  if (version === undefined || !Object.hasOwn(BUILDPACKS_OFFERS, language)) return undefined;
  const offers = BUILDPACKS_OFFERS[language as keyof typeof BUILDPACKS_OFFERS];
  if (offered(version, offers)) return undefined;
  return { name: RUNTIME_NAMES[language], version, next: nextOffered(version, offers) };
}

/** Says that the app can't be built with this release's workflow, for a run that writes none. */
export function warnDroppedRuntime(
  { reporter }: Pick<PhaseDeps, "reporter">,
  plan: DeployPlan,
  command: string,
): void {
  const dropped = droppedRuntime(plan);
  if (dropped === undefined) return;
  const { name, version, next } = dropped;
  reporter.warn(
    `The Buildpacks builder of this OpsCrew version doesn't offer ${name} ${version}. The deploy workflow in your repository goes on building ${plan.app.name}, but \`${command}\` can't write a new one until the app is on ${name} ${next} or built with Railpack.`,
  );
}

/**
 * Stops `command` before it changes anything when the deploy workflow it would write can't build
 * the app: `pack` fails on a version its builder doesn't have.
 * @throws OpsCrewError `PHASE_PRECONDITION`, naming the version to move to and Railpack.
 */
export function requireOfferedRuntime(
  plan: DeployPlan,
  run: { command: string; flags: string },
): void {
  const dropped = droppedRuntime(plan);
  if (dropped === undefined) return;
  const { name, version, next } = dropped;
  const file = planFile(plan);
  const design = `\`opscrew design${run.flags}\``;
  const railpack =
    plan.app.build?.chosen === "user"
      ? `set app.build.builder to railpack in ${file} and run ${design}`
      : `run ${design}, which builds it with Railpack instead`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${file} builds ${plan.app.name} with Buildpacks and ${name} ${version}, which the Buildpacks builder of this OpsCrew version doesn't offer, so the next deploy could not build the app. Nothing was changed.`,
    {
      hint: `Move the app to ${name} ${next}, which the builder offers: set it where the app declares its version (app.build.runtime.version in ${file} when it declares none), then run \`opscrew analyze${run.flags}\` and ${design}. Or keep ${name} ${version}: ${railpack}. Then run \`${run.command}${run.flags}\` again.`,
    },
  );
}
