/**
 * The variables an app at a managed cloud has on its compute, whoever set them (issue #540): in the
 * console, with the cloud's command line or in a deploy OpsCrew didn't write. A deploy sets only the
 * plan's, so what the plan doesn't list stops provision, by name, before anything changes; the
 * values of the others move to the store (`gatherManagedValues`).
 */
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedAppEnv } from "../design/managed-php";

/** The compute an app runs on now, which may be another one than its plan's. */
export interface RunningCompute {
  /** As the provider's design names it. */
  computeKind: string;
  /** In a sentence: `the app's Cloud Run service`. */
  title: string;
  /** How to take a variable off it: `in the Cloud Run console`. */
  removal: string;
  /**
   * For a compute that gives the app no variable from the store: how to put the value of a
   * variable there, so that the app can read it itself.
   */
  storeItself?: (name: string) => string;
}

/** The platform's own, and what OpsCrew alone sets, now or for an earlier plan. */
const NOT_THE_USERS = /^(?:PORT|K_SERVICE|K_REVISION|K_CONFIGURATION|OCTANE_\w+|OPSCREW_\w+)$/;

/**
 * The plan's variables that the running app has on its compute.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming those the next deploy, or the apply, would
 * remove; nothing changed.
 */
export async function runningVariables(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    connector: Pick<ManagedCloudConnector, "runningVariables" | "storedSecrets">;
    region: string;
    /** Absent while the app doesn't run, or where nothing can say what it has. */
    runs: RunningCompute | undefined;
    workers?: readonly string[];
    /** The command to run again. */
    again: string;
  },
): Promise<string[]> {
  const { plan, connector, region, runs, workers, again } = input;
  if (runs === undefined) return [];
  const app = { region, appName: plan.app.name, environment: deps.paths.environment };
  const { computeKind, title, removal, storeItself } = runs;
  const settings = managedAppEnv(plan);
  const found = (
    (await connector.runningVariables?.({
      ...app,
      computeKind,
      ...(workers === undefined ? {} : { workers }),
    })) ?? []
  ).filter((name) => !NOT_THE_USERS.test(name) && !Object.hasOwn(settings, name));
  if (found.length === 0) return [];
  if (storeItself !== undefined) {
    const one = found.length === 1;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${listText(found)} ${one ? "is" : "are"} set on ${title} itself, and the apply would remove ${one ? "it" : "them"}: there the app reads its settings from its store when it starts. Nothing was changed.`,
      {
        hint: `Put ${one ? "the value" : "each value"} in the store (${found.map(storeItself).join(", ")}), deploy a version of the app that reads ${one ? "it" : "them"} from there, remove ${one ? "it" : "them"} ${removal}, then run \`${again}\` again. A setting that isn't secret can go in your Dockerfile instead (ENV). \`opscrew design --set compute=<compute>\` moves the app to a compute that gives it its variables.`,
      },
    );
  }
  const listed = new Set(plan.app.env.map(({ name }) => name));
  const others = found.filter((name) => !listed.has(name));
  // One the plan had, and the user took out of it: the store still has it.
  const dropped =
    others.length === 0 ? [] : await connector.storedSecrets?.({ ...app, names: others });
  const unlisted = others.filter((name) => dropped?.includes(name) !== true);
  if (unlisted.length > 0) {
    const it = unlisted.length === 1 ? "it" : "them";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${listText(unlisted)} ${unlisted.length === 1 ? "is" : "are"} set on ${title}, and opscrew/plan.yaml doesn't list ${it}: the next deploy would remove ${it}. Nothing was changed.`,
      {
        hint: `Run \`opscrew design\`, which lists the variables the app's code reads, then \`${again}\` again: the values move with it. Add one that design doesn't find to app.env in opscrew/plan.yaml yourself (name: ${unlisted[0]}, secret: true, source: user). If the app needs ${it} no longer, remove ${it} first: ${removal}.`,
      },
    );
  }
  return found.filter((name) => listed.has(name));
}
