/**
 * The variables an app at a managed cloud has on its compute, whoever set them (issue #540): in the
 * console, with the cloud's command line or in a deploy OpsCrew didn't write. The cloud's connector
 * compares them with what OpsCrew sets and stores, and says only names. A deploy sets only the
 * plan's, so one that only the running app has and the plan doesn't list stops provision before
 * anything changes; the values of the others move to the store (`gatherManagedValues`), and the
 * approval names each that the next deploy replaces or removes.
 */
import type { IacEngine, ManagedCloudConnector } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { isBuildValue } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { formerAppEnv, managedAppEnv } from "../design/managed-php";
import { managedCloudName } from "../shared/managed-cloud";
import { readAppValues } from "../values/record";

/** The compute an app runs on now, which may be another one than its plan's. */
export interface RunningCompute {
  /** As the provider's design names it. */
  computeKind: string;
  /** Its address in the state. */
  address: string;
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

/** What the running app has on its compute, by name. */
export interface RunningVariables {
  /** In a sentence: `the app's Cloud Run service`. */
  title: string;
  /** What puts OpsCrew's in their place: `the next deploy`. */
  by: string;
  /** The plan's, but those OpsCrew sets as plain values. */
  names: readonly string[];
  /** The plan's, or OpsCrew's own, for which OpsCrew has another value. */
  replaced: readonly string[];
  /** Those the plan no longer lists. */
  removed: readonly string[];
}

/** The platform's own, and the names that only OpsCrew uses. */
const NOT_THE_USERS = /^(?:PORT|K_SERVICE|K_REVISION|K_CONFIGURATION|OPSCREW_\w+)$/;

/**
 * What the running app has on its compute, before anything is planned; `undefined` while it doesn't
 * run, or where nothing can say what it has.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the variables the next deploy, or the apply,
 * would lose, and when the cloud doesn't find what the state has; nothing changed.
 */
export async function runningVariables(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    connector: Pick<ManagedCloudConnector, "runningVariables">;
    engine: Pick<IacEngine, "info">;
    region: string;
    runs: RunningCompute | undefined;
    workers?: readonly string[];
    /** The one secret with all of the app's values, where the design has one. */
    bundle?: string;
    /** Says which of the app's variables the store has. */
    stored: Pick<ManagedCloudConnector, "storedSecrets">;
    /** The command to run again. */
    again: string;
  },
): Promise<RunningVariables | undefined> {
  const { plan, connector, engine, region, runs, workers, bundle, again } = input;
  if (runs === undefined || connector.runningVariables === undefined) return undefined;
  const { computeKind, address, title, removal, storeItself } = runs;
  const settings = managedAppEnv(plan);
  const there = await connector.runningVariables({
    region,
    appName: plan.app.name,
    environment: deps.paths.environment,
    computeKind,
    ...(workers === undefined ? {} : { workers }),
    settings,
    former: formerAppEnv(plan),
    ...(bundle === undefined ? {} : { bundle }),
  });
  if (there === undefined) {
    const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
    const gone = await goneTexts(deps, input, settings);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The infrastructure's state on this computer has ${title}, but ${cloud} has none in ${region}, so OpsCrew can't tell what the app has there. Nothing was changed.`,
      {
        hint: `Check that the credentials in this terminal are for the account, subscription or project the app runs in. If someone deleted the service there, ${gone.lost}run \`${programOf(engine)} state rm ${address}\` in ${plan.infra.dir}, then \`${again}\` again, which makes it anew.${gone.kept}`,
      },
    );
  }
  const found = there.filter(({ name }) => !NOT_THE_USERS.test(name));
  const others = found.filter(({ name }) => !Object.hasOwn(settings, name));
  if (storeItself !== undefined) {
    const lost = others.filter(({ state }) => state !== "former").map(({ name }) => name);
    if (lost.length > 0) {
      const one = lost.length === 1;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${listText(lost)} ${one ? "is" : "are"} set on ${title} itself, and the apply would remove ${one ? "it" : "them"}: there the app reads its settings from its store when it starts. Nothing was changed.`,
        {
          hint: `Put ${one ? "the value" : "each value"} in the store (${lost.map(storeItself).join(", ")}), deploy a version of the app that reads ${one ? "it" : "them"} from there, remove ${one ? "it" : "them"} ${removal}, then run \`${again}\` again. A setting that isn't secret can go in your Dockerfile instead (ENV). \`opscrew design --set compute=<compute>\` moves the app to a compute that gives it its variables.`,
        },
      );
    }
  }
  const listed = new Set(plan.app.env.map(({ name }) => name));
  const unlisted = others.filter(({ name }) => !listed.has(name));
  const lost = unlisted.filter(({ state }) => state === "only-there").map(({ name }) => name);
  if (lost.length > 0) {
    const it = lost.length === 1 ? "it" : "them";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${listText(lost)} ${lost.length === 1 ? "is" : "are"} set on ${title}, and opscrew/plan.yaml doesn't list ${it}: the next deploy would remove ${it}. Nothing was changed.`,
      {
        hint: `Run \`opscrew design\`, which lists the variables the app's code reads, then \`${again}\` again: the values move with it. Add one that design doesn't find to app.env in opscrew/plan.yaml yourself (name: ${lost[0]}, secret: true, source: user). If the app needs ${it} no longer, remove ${it} first: ${removal}.`,
      },
    );
  }
  const planned = found.filter((one) => !unlisted.includes(one));
  return {
    title,
    by: storeItself === undefined ? "the next deploy" : "the apply",
    names: others.filter(({ name }) => listed.has(name)).map(({ name }) => name),
    replaced: planned.filter(({ state }) => state === "differs").map(({ name }) => name),
    removed: unlisted.map(({ name }) => name),
  };
}

/** The engine as a terminal finds it, on the PATH or not. */
function programOf({ info }: Pick<IacEngine, "info">): string {
  return /\s/.test(info.binary) ? `"${info.binary}"` : info.binary;
}

/**
 * What went with a deleted service, for its hint: the plan's variables that neither the store nor
 * OpsCrew's record has, and those the record alone has kept.
 */
async function goneTexts(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    region: string;
    stored: Pick<ManagedCloudConnector, "storedSecrets">;
  },
  settings: Readonly<Record<string, string>>,
): Promise<{ lost: string; kept: string }> {
  const { plan, region, stored } = input;
  const names = plan.app.env
    .filter(
      (one) => one.name !== "PORT" && !isBuildValue(one) && !Object.hasOwn(settings, one.name),
    )
    .map(({ name }) => name);
  const held =
    (await stored.storedSecrets?.({
      region,
      appName: plan.app.name,
      environment: deps.paths.environment,
      names,
    })) ?? [];
  const record = await readAppValues(deps);
  const without = names.filter((name) => !held.includes(name));
  const kept = without.filter((name) => record?.app[name] !== undefined);
  const lost = without.filter((name) => !kept.includes(name));
  const one = lost.length === 1;
  return {
    lost:
      lost.length === 0
        ? ""
        : `what was set there is gone with it, and OpsCrew's store has no value for ${listText(lost)}: set ${one ? "it" : "each"} to the app's own value in this terminal first, or the app gets a new one, such as the plan's empty database. Then `,
    kept:
      kept.length === 0
        ? ""
        : ` OpsCrew has kept ${listText(kept)} on this computer, and gives ${kept.length === 1 ? "it" : "them"} to the app again.`,
  };
}

/** What the approval says of `names`, whose values there give way to OpsCrew's; none without any. */
export function replacedVariablesText(
  plan: Pick<DeployPlan, "app">,
  { title, by }: Pick<RunningVariables, "title" | "by">,
  names: readonly string[],
  again: string,
): string[] {
  if (names.length === 0) return [];
  const it = names.length === 1 ? "it" : "them";
  const listed = plan.app.env.filter(({ name }) => names.includes(name));
  // What this terminal gives counts only for a secret of the user's own.
  const others = listed.filter(({ secret, source }) => !secret || source === "derived");
  const first =
    others.length === 0
      ? ""
      : `put \`source: user\` and \`secret: true\` on ${listText(others.map(({ name }) => name))} under app.env in opscrew/plan.yaml, `;
  const keep =
    listed.length === 0
      ? ""
      : ` To use ${listed.length === 1 ? "the value" : "a value"} there instead, ${first}set ${listText(listed.map(({ name }) => name))} to it in this terminal and run \`${again}\` again.`;
  return [
    `${listText(names)} ${names.length === 1 ? "has" : "have"} another value on ${title} than OpsCrew has for ${it}, and ${by} replaces ${it} with OpsCrew's.${keep}`,
  ];
}

/** What the approval says of the variables that leave with the plan; none without any. */
export function removedVariablesText({ title, by, removed }: RunningVariables): string[] {
  if (removed.length === 0) return [];
  const it = removed.length === 1 ? "it" : "them";
  return [
    `${listText(removed)} ${removed.length === 1 ? "is" : "are"} on ${title}, and opscrew/plan.yaml doesn't list ${it}: ${by} removes ${it}. To keep ${it}, list ${it} under app.env in that file.`,
  ];
}
