/**
 * A database promoted away from the app's own server (057): its old primary stays behind there,
 * stopped, with its folder. A move to another server doesn't take it: the database runs elsewhere,
 * the folder's last writes may never have reached the standby, and it goes with the old server.
 * Nothing starts it again, though the compose file there may still have the app depend on it.
 */
import { appDirs } from "@opscrew/connector-ssh-host";
import { listText } from "@opscrew/core";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { FINISH_COMMAND } from "./texts";

/** A stopped old primary on the app's old server. */
export interface OldPrimary {
  /** The database. */
  name: string;
  /** Its folder there, which no move copies. */
  folder: string;
  /** The server the database runs on now. */
  on: string;
}

/** The old primaries promotions left stopped on the app's own server. */
export function oldPrimaries(plan: DeployPlan): OldPrimary[] {
  return Object.entries(plan.deployment.replicas ?? {}).flatMap(([name, record]) => {
    const on = plan.services.find((service) => service.name === name)?.server ?? APP_SERVER;
    return record.fencedAt === undefined || record.server !== APP_SERVER || on === APP_SERVER
      ? []
      : [{ name, folder: `${appDirs(plan.app.name).data}/${name}`, on }];
  });
}

/** "db runs on the server data since its promotion". */
const runsThere = ({ name, on }: OldPrimary) =>
  `${name} runs on the server ${on} since its promotion`;

/** What the move's summary says of them; `undefined` without one. */
export function oldPrimaryWarning(plan: DeployPlan, old: string): string | undefined {
  const left = oldPrimaries(plan);
  if (left.length === 0) return undefined;
  const folders = listText(left.map(({ folder }) => folder));
  return `${listText(left.map(runsThere))}. What ${left.length === 1 ? "its stopped old primary" : "their stopped old primaries"} left in ${folders} on ${old} is not copied, and the move never starts ${left.length === 1 ? "it" : "them"}: \`${FINISH_COMMAND}\` deletes that data with the app's other data there. If you want its last writes, which may never have reached the new primary, copy ${folders} somewhere else before you run \`${FINISH_COMMAND}\`.`;
}

/** Why `--empty` can't name one of them, for the hint; empty when `names` has none. */
export function oldPrimaryNotMoved(plan: DeployPlan, names: readonly string[]): string {
  return oldPrimaries(plan)
    .filter(({ name }) => names.includes(name))
    .map((one) => ` ${runsThere(one)}, and the move doesn't copy its stopped old primary.`)
    .join("");
}

/** What of the old side's data the move didn't copy, for the removal's warning. */
export function oldPrimaryLeftOut(plan: DeployPlan): string {
  const left = oldPrimaries(plan);
  if (left.length === 0) return "";
  return `, except ${listText(left.map(({ folder }) => folder))} (${listText(left.map(runsThere))})`;
}
