/**
 * `opscrew destroy` with the domain in OpsCrew Managed DNS (#187), on a server OpsCrew created and
 * on the user's own: after the teardown, the records OpsCrew wrote for this deployment go through
 * their own removal plan. A refusal or failure leaves the teardown standing; what stays is answered
 * for the "What remains" list. Behind an edge proxy they go before the edge instead
 * ({@link removeNamesBeforeEdge}), so no name is left at an edge that is gone.
 */
import type { ResourceChange } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { createDnssrvClient, type DnssrvClient } from "../dnssrv/client";
import {
  type DnssrvEdge,
  dnssrvEdgeOf,
  edgesDeleted,
  isOwnEdgeAddress,
  readDnssrvEdge,
  readServedNames,
  recordDnssrvEdge,
  recordServedNames,
  servedDomain,
  validationNames,
} from "../dnssrv/edge";
import {
  doubtfulAtEdge,
  doubtfulAtServer,
  doubtfulNote,
  leftAtEdge,
  leftAtServer,
  leftNote,
  removeLeftAtEdge,
  servedWww,
} from "../dnssrv/left";
import { dnssrvTargetDomain, removeDnssrvRecords } from "../dnssrv/records";
import type { ServerAddress } from "../shared";

/**
 * What a removal of the plan's names looks at behind `edge`, or at the server's own address. At an
 * address that apps share, `www.` only when this app had it.
 */
async function atEdge(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  edge: DnssrvEdge | undefined,
): Promise<{ edge?: DnssrvEdge; hostnames?: string[] }> {
  const { domain, www } = plan.dns;
  const at = edge === undefined ? {} : { edge };
  if (domain === undefined || www || (edge !== undefined && isOwnEdgeAddress(edge.cname)))
    return at;
  const record = await readServedNames(deps.paths);
  const recorded = record?.domain === domain && record.hostnames.includes(`www.${domain}`);
  if (await servedWww(deps, plan, { domain, cname: edge?.cname ?? "", www: recorded })) return at;
  return { ...at, hostnames: [domain, ...validationNames(domain).slice(0, 1)] };
}

/** What {@link removeNamesBeforeEdge} did: the records left, for "What remains". */
export interface NamesRemoved {
  left: string[];
  /** False when nothing was deleted, since what is there points elsewhere. */
  deleted: boolean;
}

/** The names an edit of the plan left at the edge, which no other removal looks at (#599). */
async function removeStrays(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    client: DnssrvClient | undefined;
    changes: readonly ResourceChange[];
    outputs: () => Promise<Readonly<Record<string, unknown>>>;
    command: string;
  },
): Promise<boolean> {
  const client = () => input.client ?? createDnssrvClient(deps);
  const look = {
    ...{ plan, client, teardown: true as const },
    state: {
      id: edgesDeleted(input.changes)[0] ?? plan.dns.edge,
      outputs: () => input.outputs().catch(() => undefined),
    },
  };
  const strays = await leftAtEdge(deps, look);
  const doubtful = await doubtfulAtEdge(deps, { ...look, left: strays });
  if (doubtful !== undefined) deps.reporter.warn(doubtfulNote(doubtful, plan.app.name));
  if (strays === undefined) return false;
  if (strays.unseen === true) deps.reporter.warn(leftNote(strays));
  const { applied } = await removeLeftAtEdge(deps, strays, {
    ...{ plan, client: client(), command: input.command, phase: "provision" },
    unchanged: `Nothing was deleted: ${strays.displayName} and the server are still there.`,
  });
  return applied;
}

/**
 * `opscrew destroy` behind an edge proxy (#599): the names go before the teardown deletes the edge,
 * as `changes` show it. Refused or failed, it throws: the edge and the server stay, and the app
 * keeps working. The edge is read from the state's `outputs`, or else from this computer's record.
 * Undefined with no edge to delete.
 */
export async function removeNamesBeforeEdge(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    client: DnssrvClient | undefined;
    address: ServerAddress | undefined;
    changes: readonly ResourceChange[];
    outputs: () => Promise<Readonly<Record<string, unknown>>>;
    command: string;
  },
): Promise<NamesRemoved | undefined> {
  if (input.changes.length === 0) return undefined;
  const strays = await removeStrays(deps, plan, input);
  const only = strays ? { left: [], deleted: true } : undefined;
  if (plan.dns.provider !== "dnssrv" || plan.dns.domain === undefined) return only;
  const ids = [
    ...new Set([
      ...edgesDeleted(input.changes),
      ...(plan.dns.edge === undefined ? [] : [plan.dns.edge]),
    ]),
  ];
  const [id] = ids;
  if (id === undefined) return only;
  const names = listText(ids.map((edge) => edgeProvider(edge).displayName));
  const stays = `${names} and the server are still there, and the app keeps working.`;
  try {
    const at = { ...plan, dns: { ...plan.dns, edge: id as DeployPlan["dns"]["edge"] } };
    const edge =
      dnssrvEdgeOf(at, await input.outputs().catch(() => ({}))) ??
      (await readDnssrvEdge(deps.paths, at));
    // An edit of the plan that was never deployed: another app may have that name at the address.
    const served = servedDomain(plan);
    if (
      edge !== undefined &&
      !isOwnEdgeAddress(edge.cname) &&
      served !== undefined &&
      served !== plan.dns.domain
    ) {
      return { left: [], deleted: strays };
    }
    const { left, applied } = await removeDnssrvRecords(deps, {
      client: input.client ?? createDnssrvClient(deps),
      plan,
      command: input.command,
      phase: "provision",
      address: input.address,
      ...(await atEdge(deps, plan, edge)),
      unchanged: stays,
    });
    await recordDnssrvEdge(deps.paths, plan, undefined);
    return {
      left: leftRecords(plan, left, { address: input.address, edge }),
      // With nothing there at all, an earlier run deleted them.
      deleted: strays || applied || left.length === 0,
    };
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    const said = error.message.replace(
      /\s*(?:Nothing(?: in OpsCrew Managed DNS)? was changed|The records stay)\./g,
      "",
    );
    throw new OpsCrewError(
      error.code,
      `The names of ${plan.app.name} go before ${names} does, and that did not happen: ${said}${said.includes(stays) ? "" : ` ${names} and the server are still there.`}`,
      {
        hint: `${error.hint ?? `Run \`${input.command}\` again.`} If the zone is no longer in OpsCrew Managed DNS, set dns.provider to none and dns.proxied to false and remove dns.edge in opscrew/plan.yaml, then run \`${input.command}\` again.`,
        cause: error,
      },
    );
  }
}

/** A stop after {@link removeNamesBeforeEdge} and before the server went: it says the names are gone. */
export function withoutNames(error: unknown): unknown {
  if (!(error instanceof OpsCrewError)) return error;
  return new OpsCrewError(
    error.code,
    `${error.message} The app's names are already deleted in OpsCrew Managed DNS, so visitors no longer reach it.`,
    {
      hint: `${error.hint === undefined ? "" : `${error.hint} `}To keep the app instead, run \`opscrew provision\`, which writes its names again.`,
      cause: error,
    },
  );
}

/** The "What remains" line of the records {@link removeDnssrvRecords} left. */
function leftRecords(
  plan: DeployPlan,
  left: readonly string[],
  { address, edge }: { address: ServerAddress | undefined; edge: DnssrvEdge | undefined },
): string[] {
  if (left.length === 0) return [];
  const domain = dnssrvTargetDomain(plan);
  const label = plan.environment?.previews !== undefined ? `*.${domain}` : domain;
  if (plan.dns.edge !== undefined && edge === undefined) {
    return [
      `records at ${label} in OpsCrew Managed DNS (${left.join("; ")}): OpsCrew has no record of this deployment's edge on this computer, so it left them; delete them in the OpsCrew dashboard if they were this app's`,
    ];
  }
  return [
    address === undefined
      ? `records at ${label} in OpsCrew Managed DNS (${left.join("; ")}): OpsCrew has no record of this deployment's address on this computer, so it left them; delete them in the OpsCrew dashboard if they were this app's`
      : `records at ${label} in OpsCrew Managed DNS that point at another address (${left.join("; ")}): OpsCrew left them, since this deployment did not use that address`,
  ];
}

/**
 * After the teardown: the records OpsCrew wrote for this deployment at its address, those of an
 * earlier domain included. Answers what stays, for "What remains".
 */
export async function removeDeploymentRecords(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: DnssrvClient | undefined,
  /** The deployment's address, read before the teardown forgot it. */
  address: ServerAddress | undefined,
): Promise<string[]> {
  const earlier = await removeEarlierNames(deps, plan, client, address);
  return [...earlier, ...(await removeCurrentNames(deps, plan, client, address))];
}

/** The names an edit of the plan left at the server (#607), through a removal plan of their own. */
async function removeEarlierNames(
  deps: PhaseDeps,
  plan: DeployPlan,
  given: DnssrvClient | undefined,
  address: ServerAddress | undefined,
): Promise<string[]> {
  const client = () => given ?? createDnssrvClient(deps);
  const stays = (names: readonly string[]) =>
    `the records OpsCrew wrote for ${listText(names)} in OpsCrew Managed DNS: delete them in the OpsCrew dashboard`;
  let names: string[] = [];
  try {
    const look = { plan, client, teardown: true as const, address };
    const left = await leftAtServer(deps, look);
    const doubtful = await doubtfulAtServer(deps, { ...look, left });
    if (doubtful !== undefined) deps.reporter.warn(doubtfulNote(doubtful, plan.app.name));
    if (left === undefined) return [];
    names = left.names;
    await removeLeftAtEdge(deps, left, {
      ...{ plan, client: client(), command: "opscrew destroy", phase: "provision" },
      unchanged: "The records in OpsCrew Managed DNS stay.",
    });
    return left.unseen === true ? [stays(names)] : [];
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    deps.reporter.warn(error.message);
    return names.length === 0 ? [] : [stays(names)];
  }
}

async function removeCurrentNames(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: DnssrvClient | undefined,
  /** The deployment's address, read before the teardown forgot it. */
  address: ServerAddress | undefined,
): Promise<string[]> {
  const domain = dnssrvTargetDomain(plan);
  if (plan.dns.provider !== "dnssrv" || domain === undefined) return [];
  const previews = plan.environment?.previews !== undefined;
  const label = previews ? `*.${domain}` : domain;
  const served = servedDomain(plan);
  if (!previews && served !== undefined && served !== domain) {
    // An edit of the plan that was never deployed: another app on the server may have that name.
    await recordServedNames(deps.paths, plan, undefined);
    return [];
  }
  const edge = await readDnssrvEdge(deps.paths, plan);
  try {
    const { left } = await removeDnssrvRecords(deps, {
      client: client ?? createDnssrvClient(deps),
      plan,
      command: "opscrew destroy",
      phase: "provision",
      address,
      ...(await atEdge(deps, plan, edge)),
    });
    await recordDnssrvEdge(deps.paths, plan, undefined);
    await recordServedNames(deps.paths, plan, undefined);
    return leftRecords(plan, left, { address, edge });
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    deps.reporter.warn(error.message);
    return [
      `the records OpsCrew wrote for ${label} in OpsCrew Managed DNS: delete them in the OpsCrew dashboard`,
    ];
  }
}
