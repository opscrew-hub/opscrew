/**
 * `opscrew vpn add` and `vpn remove` on an environment that sends to another environment's
 * monitoring server (feature 020, US3, US5 #5): that server's interface for this network learns of
 * the device too, over its owner's login, so the device reaches Grafana at once, unless OpsCrew
 * made that server's firewall, which has only its owner's network's port open (#750).
 */
import { type DeployPlan, MONITORING_GRAFANA_PORT } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readOwnerPlan } from "../monitoring/repository";
import { joinedOn, monitoringOwner, otherServer } from "../network/owner";
import type { NetworkServer } from "../provision/network";
import { elsewhere } from "../shared/host-keys";
import { monitoringClosedTo } from "./closed-ports";
import { networkServer, type VpnServices } from "./servers";

/** The monitoring server another environment owns, as `opscrew vpn` changes it. */
export interface SharedMonitoringServer {
  /** The server, inspected now over its owner's login. */
  server: NetworkServer;
  /** `server monitoring of opscrew/plan.yaml`. */
  words: string;
  /** Grafana's address for the devices on this plan's network. */
  grafana: string;
  /** That server's firewall keeps this network's devices out ({@link monitoringClosedTo}). */
  closed: boolean;
}

/**
 * The monitoring server another environment owns that `plan` sends to (`where.kind` "shared"),
 * inspected read-only now over its owner's login, when it has this network's interface already;
 * `undefined` for every other plan, and before provision has joined that server (provision adds
 * the interface with the network's devices then).
 * @throws OpsCrewError `PHASE_PRECONDITION` before any change when the owner's plan is gone or no
 * longer runs that server, or when its login is not on this computer.
 */
export async function sharedMonitoringServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<VpnServices, "remote" | "host">,
): Promise<SharedMonitoringServer | undefined> {
  const owner = monitoringOwner(deps.paths, plan);
  const member = plan.network?.members.find((m) => m.name === owner?.server);
  if (owner === undefined || member === undefined) return undefined;
  const ownerPlan = await readOwnerPlan(deps, owner, "Nothing was changed.");
  const server = await networkServer(
    elsewhere(deps, owner.paths),
    ownerPlan,
    owner.server,
    services,
  );
  if (!joinedOn(plan, server.facts)) return undefined;
  return {
    server,
    words: otherServer(owner),
    grafana: `http://${member.address}:${MONITORING_GRAFANA_PORT}`,
    closed: monitoringClosedTo(plan, ownerPlan, owner.server),
  };
}

/**
 * The name of the monitoring server another environment owns that `plan` sends to, when its
 * firewall keeps this network's devices out ({@link monitoringClosedTo}); undefined otherwise, and
 * when the owner's plan can't be read.
 */
export async function closedMonitoringServer(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<string | undefined> {
  const owner = monitoringOwner(deps.paths, plan);
  if (owner === undefined) return undefined;
  const ownerPlan = await readOwnerPlan(deps, owner, "Nothing was changed.").catch(() => undefined);
  return ownerPlan !== undefined && monitoringClosedTo(plan, ownerPlan, owner.server)
    ? owner.server
    : undefined;
}
