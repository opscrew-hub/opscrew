/** `destroy` and an app's servers on demand (feature 100, T10021). */
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { PoolRemovalInput } from "../provision/pool-removal";
import { previewCreatedServers, removeCreatedServers } from "../provision/pool-removal";
import { storageVolumeName } from "../provision/servers";
import { readPoolRecord } from "../shared/pool-record";
import { extraCloudServers } from "../shared/servers";
import type { DestroyOptions, DestroyResult, DestroyServices } from "./types";

/**
 * Every name `destroy` asks for, in the order it asks: the app's, each extra server's OpsCrew created,
 * and each of their storage volumes'. The servers on demand have an approval of their own.
 */
export function destroyConfirmNames(plan: Pick<DeployPlan, "app" | "servers">): string[] {
  const extras = extraCloudServers(plan);
  const volumes = extras.filter((server) =>
    plan.servers?.some((each) => each.name === server.name && each.storage !== undefined),
  );
  return [
    plan.app.name,
    ...extras.map((server) => server.resource),
    ...volumes.map((server) => storageVolumeName(plan, server.name)),
  ];
}

/** `destroy` again with the choices of this run: as a person types it, and as a script gives it. */
export function destroyCommands(
  plan: DeployPlan,
  flag: string,
  options: DestroyOptions,
): Pick<PoolRemovalInput, "command" | "scriptCommand"> {
  const command = [
    `opscrew destroy${flag}`,
    ...(options.deleteData === true ? ["--delete-data"] : []),
    ...(options.undoHost === true ? ["--undo-host"] : []),
    ...(typeof options.snapshot === "boolean"
      ? [options.snapshot ? "--snapshot" : "--no-snapshot"]
      : []),
    ...(options.engine === "tofu" || options.engine === "terraform"
      ? [`--engine ${options.engine}`]
      : []),
    ...(options.hostKey === undefined ? [] : [`--host-key ${options.hostKey}`]),
    ...(options.skipOtherAppsCheck === true ? ["--skip-other-apps-check"] : []),
  ].join(" ");
  const names = destroyConfirmNames(plan).map((name) => ` --confirm ${name}`);
  return { command, scriptCommand: `${command}${names.join("")}` };
}

interface PoolContext extends Pick<PoolRemovalInput, "command" | "scriptCommand" | "appDeleted"> {
  services: DestroyServices;
  planOnly?: boolean | undefined;
}

/**
 * With nothing deployed: deletes the servers on demand this computer still knows of. Undefined
 * when it knows of none.
 */
export async function removePoolOnly(
  deps: PhaseDeps,
  plan: DeployPlan,
  { planOnly, ...context }: PoolContext,
): Promise<DestroyResult | undefined> {
  if ((await readPoolRecord(deps.paths)) === undefined) return undefined;
  deps.reporter.info(
    `Nothing is deployed for ${plan.app.name}, but it may still have servers that OpsCrew made on demand. OpsCrew deletes only those.`,
  );
  const input: PoolRemovalInput = { ...context, plan, what: "everything", phase: "provision" };
  if (planOnly === true) {
    const pool = await previewCreatedServers(deps, input);
    if (pool !== undefined) deps.reporter.info(poolScriptLine(input, pool));
  } else {
    await removeCreatedServers(deps, input);
  }
  return { destroyed: [], secretsRemoved: [], remaining: [] };
}

/** How a script runs what `--plan-only` showed. */
export function poolScriptLine(
  { command, scriptCommand }: Pick<PoolRemovalInput, "command" | "scriptCommand">,
  { hash, confirm }: { hash: string; confirm?: string },
): string {
  const name = confirm === undefined ? "" : ` --confirm ${confirm}`;
  return `To run it in a script: \`${scriptCommand ?? command} --approve ${hash}${name}\`.`;
}
