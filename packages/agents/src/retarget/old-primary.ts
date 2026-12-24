/**
 * A database promoted away from the app's own server (057): its old primary stays behind there,
 * stopped, with its folder. A move to another server doesn't take it: the database runs elsewhere,
 * the folder's last writes may never have reached the standby, and it goes with the old server.
 * Nothing starts it again, though the compose file there may still have the app depend on it.
 */
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import { appDirs } from "@opscrew/connector-ssh-host";
import { listText } from "@opscrew/core";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { MoveBase } from "./session";
import type { MoveSide } from "./sides/types";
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

/**
 * Those of {@link oldPrimaries} whose container is on `side`'s server: the plan keeps the record
 * after a move, and a second move leaves a server that never had them. All of them when Docker
 * there can't be asked, since a warning too many loses nothing.
 */
export async function oldPrimariesOn(
  session: MoveBase,
  side: Pick<MoveSide, "docker">,
): Promise<OldPrimary[]> {
  const all = oldPrimaries(session.plan);
  if (all.length === 0) return all;
  try {
    const docker = await side.docker(session);
    try {
      const containers = await docker.client.listContainers([
        `${COMPOSE_PROJECT_LABEL}=${session.plan.app.name}`,
      ]);
      const there = new Set(containers.map(({ labels }) => labels[COMPOSE_SERVICE_LABEL]));
      return all.filter(({ name }) => there.has(name));
    } finally {
      await docker.close();
    }
  } catch {
    return all;
  }
}

/** "db runs on the server data since its promotion". */
const runsThere = ({ name, on }: OldPrimary) =>
  `${name} runs on the server ${on} since its promotion`;

/** What the move's summary says of those on the old side (`left`); `undefined` without one. */
export function oldPrimaryWarning(left: readonly OldPrimary[], old: string): string | undefined {
  if (left.length === 0) return undefined;
  const folders = listText(left.map(({ folder }) => folder));
  return `${listText(left.map(runsThere))}. What ${left.length === 1 ? "its stopped old primary" : "their stopped old primaries"} left in ${folders} on ${old} is not copied, and the move never starts ${left.length === 1 ? "it" : "them"}: \`${FINISH_COMMAND}\` deletes that data with the app's other data there. If you want its last writes, which may never have reached the new primary, copy ${folders} somewhere else before you run \`${FINISH_COMMAND}\`.`;
}

/** Why `--empty` can't name one of `left`, for the hint; empty when `names` has none. */
export function oldPrimaryNotMoved(left: readonly OldPrimary[], names: readonly string[]): string {
  return left
    .filter(({ name }) => names.includes(name))
    .map((one) => ` ${runsThere(one)}, and the move doesn't copy its stopped old primary.`)
    .join("");
}

/** What of the old side's data the move didn't copy (`left`), for the removal's warning. */
export function oldPrimaryLeftOut(left: readonly OldPrimary[]): string {
  if (left.length === 0) return "";
  return `, except ${listText(left.map(({ folder }) => folder))} (${listText(left.map(runsThere))})`;
}
