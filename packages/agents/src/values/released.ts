/**
 * `opscrew values set|unset` where the user releases the app (`environment.runner: none`, feature 123,
 * FR-12307): the secrets go to the store on the app's server and no Git host is asked. With
 * `--redeploy` one approval covers the change and the start that gives the app the values; without it
 * the app keeps the ones it runs with, and the command that starts it with the new ones is named.
 */
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { isBuildValue } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireNewestStore } from "../provision/known-values";
import {
  approveServerSecrets,
  changedOnServer,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import { startAgain } from "../release/again";
import type { CoveredChange } from "../release/change";
import { openRun, releasedEnvironment } from "../release/environment";
import { releaseApp } from "../release/run";
import { shortCommit } from "../release/show";
import { writePlanIfChanged } from "../shared/plan-file";
import {
  type ChangedValues,
  type CheckedChange,
  changedPlan,
  changedRecord,
  refuse,
  type SecretChange,
  serverSecrets,
  variableOf,
  withBucketKey,
} from "./index";
import { type RecordedValues, writeAppValues } from "./record";
import { storedWords } from "./stored";

export interface ReleasedValuesOptions {
  /** `--plan-only`: show the plan, and neither follow nor note another run. */
  planOnly?: boolean;
  /** `--approve <hash>` of a script. */
  approved?: readonly string[];
  services?: ServerSecretsServices;
}

/** The secrets the store on the server lacks as this computer recorded them: an earlier change was cut. */
async function unsent(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: RecordedValues,
  services: ServerSecretsServices | undefined,
): Promise<SecretChange[]> {
  const all = await serverSecrets(deps, plan, { app: {}, build: {} }, values);
  const changed = await changedOnServer(
    deps,
    plan,
    Object.fromEntries(all.map(({ name, value = "" }) => [name, value])),
    services,
  );
  return all.filter(({ name }) => changed.includes(name));
}

/**
 * Changes `values` of the environment as {@link CheckedChange} let them through.
 * @throws OpsCrewError before any change for a value no build takes, a start that can't work now, or an
 * approval refused; after the change, one that names the command which finishes it.
 */
export async function changeReleasedValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  checked: CheckedChange,
  values: Readonly<Record<string, string>>,
  options: ReleasedValuesOptions = {},
): Promise<ChangedValues> {
  const { names, record, flags } = checked;
  const { services } = options;
  const { environment } = deps.paths;
  for (const [name, value] of Object.entries(values)) {
    deps.redactor.addLiteral(value, "app-env");
    if (isBuildValue(variableOf(plan, name) ?? { name }) && /[\r\n]/.test(value)) {
      throw refuse(`${name} is a build value and must be a single line.`);
    }
  }
  // checkValueChange stops without a record.
  if (record === undefined) throw new Error("A released environment's values need their record.");
  const next = changedRecord(plan, record, values, names.unset);
  const withKey = (given: RecordedValues) => withBucketKey(plan, given, checked.storage);
  let secrets = await serverSecrets(deps, plan, withKey(record), withKey(next));
  if (secrets.length === 0) secrets = await unsent(deps, plan, withKey(next), services);
  const nextPlan = changedPlan(plan, names);
  const planChanged =
    nextPlan.app.env.length !== plan.app.env.length ||
    nextPlan.app.env.some(({ name }) => variableOf(plan, name) === undefined);
  const all = [...names.set, ...names.unset].sort();
  const builds = all.filter((name) => isBuildValue(variableOf(plan, name) ?? { name }));
  const buildChanged = builds.some((name) => next.build[name] !== record.build[name]);
  if (secrets.length === 0 && !planChanged && !buildChanged) {
    deps.reporter.info(
      `The ${environment} environment has these values already; nothing was changed. If the app doesn't run with them yet, ${builds.length > 0 ? `\`opscrew release <commit>${flags}\` builds it with them` : `\`opscrew release --again${flags}\` starts it with them`}.`,
    );
    return { plan, planChanged: false, unchanged: true };
  }
  const verb = names.unset.length > 0 ? "unset" : "set";
  const again = `opscrew values ${verb}${flags}`;
  const redeploys = names.redeploy === true || names.redeployNow === true;
  // The same command, for a script's --approve: the values themselves come from a file or stdin.
  const command = redeploys ? `${again} --redeploy` : again;
  await requireNewestStore(deps, plan, {
    again,
    ...(options.planOnly === true ? { planOnly: true } : {}),
    sets: all,
    services,
  });
  const lines = [
    ...(names.set.length > 0 ? [`Set: ${listText([...names.set].sort())}.`] : []),
    ...(names.unset.length > 0 ? [`Removed: ${listText([...names.unset].sort())}.`] : []),
    ...(planChanged
      ? [
          "opscrew/plan.yaml changes too. Commit it before your next release, which takes the commit's.",
        ]
      : []),
  ];
  const planStore = (covered?: true) =>
    secrets.length === 0
      ? undefined
      : approveServerSecrets(deps, plan, {
          values: Object.fromEntries(
            secrets.flatMap(({ name, value }) => (value === undefined ? [] : [[name, value]])),
          ),
          remove: secrets.filter(({ value }) => value === undefined).map(({ name }) => name),
          command: again,
          phase: "provision",
          services,
          ...(covered === undefined
            ? { intro: [...lines, notYet(builds, flags, "")], planOnly: options.planOnly }
            : { covered }),
        });

  if (!redeploys) {
    const store = (await planStore())?.first;
    if (options.planOnly === true) return { plan, planChanged: false, unchanged: true };
    await writeAppValues(deps, plan, next);
    await store?.write();
    if (planChanged) await writePlanIfChanged(deps, nextPlan);
    deps.reporter.success(storedWords([...names.set].sort(), names.unset, environment));
    // The value is stored: a server that doesn't answer now takes only the commit's name from the text.
    const commit = builds.length === 0 ? "" : await runningCommit(deps).catch(() => "");
    deps.reporter.info(notYet(builds, flags, commit));
    return { plan: nextPlan, planChanged };
  }

  const commit = builds.length > 0 ? await runningCommit(deps) : "";
  if (builds.length > 0 && commit === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${listText(builds)} ${builds.length === 1 ? "is" : "are"} built into the image, and the server doesn't say which commit it runs, so OpsCrew can't build that one again. Nothing was changed.`,
      {
        hint: `Leave --redeploy out, then build with the new value: \`opscrew release <commit>${flags}\`.`,
      },
    );
  }
  const store = (await planStore(true))?.first;
  const change: CoveredChange = {
    title: `Change ${listText(all)} of ${environment}, and start the app with ${all.length === 1 ? "it" : "them"}`,
    lines: [...lines, ...(store === undefined || store.details === "" ? [] : ["", store.details])],
    hash: sha256Hex(
      canonicalJson({
        set: [...names.set].sort(),
        unset: [...names.unset].sort(),
        store: store?.hash ?? null,
      }),
    ),
    ...(builds.length === 0
      ? {}
      : { build: Object.fromEntries(builds.map((name) => [name, next.build[name]])) }),
    command,
    apply: async (approval, approvedAs) => {
      // The record first: were it cut after the server got them, the next provision would undo it.
      await writeAppValues(deps, plan, next);
      await store?.write({ approval, approvedAs });
      if (planChanged) await writePlanIfChanged(deps, nextPlan);
      deps.reporter.success(storedWords([...names.set].sort(), names.unset, environment));
    },
    made: `The change to ${listText(all)} is stored already. Until a start succeeds, the app runs with the values from before.`,
    finish:
      builds.length > 0
        ? `opscrew release ${shortCommit(commit)}${flags}`
        : `opscrew release --again${flags}`,
  };
  const start = {
    change,
    ...(options.planOnly === true ? { planOnly: true } : {}),
    ...(options.approved === undefined ? {} : { approved: options.approved }),
  };
  if (builds.length > 0) await releaseApp(deps, { ...start, commit });
  else await startAgain(deps, start);
  return { plan: nextPlan, planChanged };
}

/** The commit the server runs; empty when it doesn't say, or nothing was released yet. */
async function runningCommit(deps: PhaseDeps): Promise<string> {
  const { facts } = await openRun(await releasedEnvironment(deps, "change the app's values"));
  return facts.running;
}

/** That the app doesn't have the values yet, and the command that gives it them. */
function notYet(builds: readonly string[], flags: string, commit: string): string {
  return builds.length > 0
    ? `The running app keeps the values from before until it is built again, since ${listText([...builds])} ${builds.length === 1 ? "is" : "are"} in its image: \`opscrew release ${commit === "" ? "<commit>" : shortCommit(commit)}${flags}\`.`
    : `The running app keeps the values from before until it starts again: \`opscrew release --again${flags}\` does that without a build, and every release does it too.`;
}
