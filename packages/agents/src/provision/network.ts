/**
 * The private network's host plans in provision (feature 018, ADR 0022): one per server of the
 * app, `app` first, each with the `network` and `network-filter` steps, shown with the server's
 * name and approved by its own hash.
 */
import { type HostFacts, TAILSCALE_INTERFACE } from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { isUserFacingError } from "@opscrew/core";
import { type DeployPlan, isMeshOnlyNetwork } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { networkPlanInputs, networkPlanStep } from "../network";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";

/** One of the app's servers, as its network host plan reaches it. */
export interface NetworkServer {
  /** `app`, or an extra server's name. */
  name: string;
  /** The login's shell: `deploy` on a server OpsCrew created, the admin login on the user's own. */
  remote: RemoteExec;
  /** What inspection found there just now. */
  facts: HostFacts;
  /** The host adapter's apply, with the root image bound for a login that is root through Docker. */
  apply: HostAdapterApi["apply"];
  /** Opens new SSH connections, for the host adapter after an SSH or firewall change. */
  verifyLogin: () => Promise<boolean>;
  /** The port sshd listens on (`networkSshPort`), which the network lets in on its interface. */
  sshPort: number;
  /** The server hosts this app alone (always so on a server OpsCrew created). */
  alone: boolean;
}

/** {@link applyNetworkPlans}' input. */
export interface NetworkPlansInput {
  plan: DeployPlan;
  /** The app's servers in order, `app` first. */
  servers: readonly NetworkServer[];
  planOnly?: boolean;
  /** The command only takes access away (`networkPlanStep`). */
  closing?: boolean;
  /** The devices the command takes off the network (`networkPlanStep`). */
  leaving?: readonly string[];
  command: string;
  phase: PhaseName;
}

/**
 * Each server's private network host plan (`networkHostPlan`, as drift plans it, with the endpoints
 * this computer knows), in `servers`' order. Each goes through {@link approveAndApplyHostPlan}:
 * shown with the server's name, approved by its own hash and applied. The server's private key
 * (the generated values' `network`) is passed only when the facts say the server lacks it or holds
 * another. With `planOnly` each is only shown and saved. Returns the outcomes by server name.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before that server's plan is shown, when the server
 * needs its key and this computer does not have it.
 */
export async function applyNetworkPlans(
  deps: PhaseDeps,
  input: NetworkPlansInput,
): Promise<Map<string, HostPlanOutcome>> {
  const { plan, command } = input;
  const outcomes = new Map<string, HostPlanOutcome>();
  const hasWireGuard = (plan.network?.members.length ?? 0) > 0;
  const hasMeshNodes = (plan.network?.mesh?.nodes.length ?? 0) > 0;
  if (plan.network === undefined || (!hasWireGuard && !hasMeshNodes)) return outcomes;
  const inputs = hasWireGuard ? await networkPlanInputs(deps, plan) : { endpoints: {}, keys: {} };
  for (const server of input.servers) {
    const step = networkPlanStep(deps, plan, server, inputs, {
      command,
      phase: input.phase,
      closing: input.closing,
      leaving: input.leaving,
      ...(input.planOnly === true ? { planOnly: true } : {}),
    });
    outcomes.set(server.name, await approveAndApplyHostPlan(deps, step));
  }
  return outcomes;
}

/** True when each of `servers`, by its facts, has its part of the private network as planned. */
export async function networkInPlace(
  deps: PhaseDeps,
  run: Pick<NetworkPlansInput, "plan" | "command" | "phase">,
  servers: readonly NetworkServer[],
): Promise<boolean> {
  const { plan, command, phase } = run;
  const wireguard = (plan.network?.members.length ?? 0) > 0;
  const inputs = wireguard ? await networkPlanInputs(deps, plan) : { endpoints: {}, keys: {} };
  try {
    return servers.every((server) =>
      networkPlanStep(deps, plan, server, inputs, { command, phase }).plan.steps.every(
        ({ state }) => state === "in-place",
      ),
    );
  } catch (error) {
    // A key this computer lacks: the run that plans it says so.
    if (!isUserFacingError(error)) throw error;
    return false;
  }
}

/**
 * Records `filtered: true` on each mesh node in `plan.network.mesh.nodes` whose `network-filter`
 * host plan on `tailscale0` for that node's address was applied or verified in-place (never
 * blocked). Returns the original `plan` reference when nothing changed.
 */
export function markMeshNodesFiltered(
  plan: DeployPlan,
  outcomes: ReadonlyMap<string, HostPlanOutcome> | readonly HostPlanOutcome[],
): DeployPlan {
  const network = plan.network;
  if (network === undefined || !isMeshOnlyNetwork(network) || network.mesh === undefined) {
    return plan;
  }
  const list = outcomes instanceof Map ? [...outcomes.values()] : outcomes;
  const filteredAddresses = new Set<string>();
  for (const outcome of list) {
    for (const step of outcome.plan.steps) {
      if (
        step.id === "network-filter" &&
        step.params.interface === TAILSCALE_INTERFACE &&
        typeof step.params.address === "string" &&
        step.state !== "blocked" &&
        (outcome.applied || step.state === "in-place")
      ) {
        filteredAddresses.add(step.params.address);
      }
    }
  }
  if (filteredAddresses.size === 0) return plan;
  let changed = false;
  const nodes = network.mesh.nodes.map((node) => {
    if (node.filtered !== true && filteredAddresses.has(node.address)) {
      changed = true;
      return { ...node, filtered: true };
    }
    return node;
  });
  if (!changed) return plan;
  return {
    ...plan,
    network: {
      ...network,
      mesh: {
        ...network.mesh,
        nodes,
      },
    },
  };
}
