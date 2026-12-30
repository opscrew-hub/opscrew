/**
 * Drift of the add-ons on a Docker Swarm (Feature 113, FR-11318): each add-on's own stack against
 * the one provision would deploy, read-only. What was deployed is told by its content (its spec
 * hash on the user's own Swarm, its stack file in Portainer), so no value is needed or read.
 */
import {
  PORTAINER_SWARM_ADDON_NAMES,
  type PortainerClient,
  planSwarmAddonStack,
} from "@opscrew/connector-portainer";
import {
  inspectSwarmAddonState,
  SWARM_ADDON_NAMES,
  type SwarmHostFacts,
  swarmAddonStackName,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import {
  enabledSwarmAddons,
  renderSwarmAddonStack,
  type SwarmAddonKind,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import {
  readSwarmAddons,
  type SwarmAddonState,
  type SwarmReadServices,
  swarmAddonHealth,
  swarmAddonsOf,
  withSwarmServices,
} from "../addons/swarm";
import type { PhaseDeps } from "../context";
import { foundSwarmAddon, swarmAddonFacts } from "../provision/portainer-flow";

/** What differs in one add-on's stack. */
export interface SwarmAddonDifference {
  title: string;
  detail: string;
  /** True when `opscrew provision` puts it right. */
  restoredByProvision: boolean;
}

const missing = (stack: string): SwarmAddonDifference => ({
  title: `Add-on stack ${stack} is missing from the Swarm`,
  detail: "Run `opscrew provision` to deploy it.",
  restoredByProvision: true,
});

const changed = (stack: string, others: readonly string[]): SwarmAddonDifference => ({
  title: `Add-on stack ${stack} differs from the plan`,
  detail:
    others.length === 0
      ? "Run `opscrew provision` to update it."
      : `${listText(others)} ${others.length === 1 ? "uses" : "use"} it too, maybe with other settings. \`opscrew provision\` updates it only from the project that made its passwords.`,
  restoredByProvision: others.length === 0,
});

const leftOver = (stack: string): SwarmAddonDifference => ({
  title: `Add-on stack ${stack} is still on the Swarm after it was turned off`,
  detail: "Run `opscrew provision` to remove it.",
  restoredByProvision: true,
});

const foreign = (stack: string): SwarmAddonDifference => ({
  title: `The stack ${stack} is not OpsCrew's`,
  detail: `OpsCrew never overwrites it: rename or remove it, or turn the add-on off with \`opscrew addon disable\`.`,
  restoredByProvision: false,
});

/** The add-ons' stacks that are there with a service down. */
function down(states: readonly SwarmAddonState[]): SwarmAddonDifference[] {
  return states
    .filter(({ services = [] }) =>
      services.some(({ running, wanted }) => running < Math.max(wanted, 1)),
    )
    .map((state) => ({
      title: `Add-on stack ${state.stack} does not run whole`,
      detail: `Now ${swarmAddonHealth(state)}`,
      restoredByProvision: false,
    }));
}

/** What differs between `plan`'s add-ons and their stacks on the user's own Swarm. */
export async function ownSwarmAddonDifferences(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  remote: RemoteExec,
  facts: SwarmHostFacts,
  dataNodeId: string,
): Promise<SwarmAddonDifference[]> {
  const enabled = enabledSwarmAddons(plan);
  const there = (addon: SwarmAddonKind) =>
    facts.stacks.some(({ name }) => name === swarmAddonStackName(addon));
  if (enabled.length === 0 && !SWARM_ADDON_NAMES.some(there)) return [];
  const { users, managedStacks } = await inspectSwarmAddonState(remote);
  const own = swarmStackName(plan.app.name);
  const found: SwarmAddonDifference[] = [];
  for (const addon of SWARM_ADDON_NAMES) {
    const stack = swarmAddonStackName(addon);
    const live = managedStacks[stack];
    if (!enabled.includes(addon)) {
      if (there(addon) && live?.addon === addon && users[addon]?.join() === own) {
        found.push(leftOver(stack));
      }
    } else if (!there(addon)) {
      found.push(missing(stack));
    } else if (live?.addon !== addon) {
      found.push(foreign(stack));
    } else {
      const { specSha256 } = renderSwarmAddonStack(plan, addon, { dataNodeId, configs: "file" });
      if (live.specSha256 !== specSha256) {
        found.push(
          changed(
            stack,
            (users[addon] ?? []).filter((user) => user !== own),
          ),
        );
      }
    }
  }
  return [...found, ...down(withSwarmServices(swarmAddonsOf(deps, plan), facts.services))];
}

/** What differs between `plan`'s add-ons and their stacks in the user's Portainer. */
export async function portainerSwarmAddonDifferences(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: PortainerClient,
  at: { environmentId: number; swarmId: string; dataNodeId: string },
  services: SwarmReadServices,
): Promise<SwarmAddonDifference[]> {
  const enabled = enabledSwarmAddons(plan);
  const { environmentId, swarmId, dataNodeId } = at;
  const facts = await swarmAddonFacts(client, plan, environmentId);
  const found: SwarmAddonDifference[] = [];
  for (const addon of PORTAINER_SWARM_ADDON_NAMES) {
    const stack = swarmAddonStackName(addon);
    const there = facts.stacks.some(({ name }) => name.toLowerCase() === stack);
    const on = enabled.includes(addon);
    if (!there) {
      if (on) found.push(missing(stack));
      continue;
    }
    const others = facts.otherUsers.get(addon) ?? [];
    const { changes } = planSwarmAddonStack(await foundSwarmAddon(client, facts, addon), {
      app: plan.app.name,
      addon,
      environmentId,
      swarmId,
      ...(on
        ? {
            action: "install",
            compose: renderSwarmAddonStack(plan, addon, { dataNodeId, configs: "inline" }).compose,
          }
        : { action: "remove" }),
    });
    if (changes.some(({ state }) => state === "blocked")) {
      if (on) found.push(foreign(stack));
    } else if (changes.some(({ state }) => state === "change")) {
      found.push(on ? changed(stack, others) : leftOver(stack));
    }
  }
  if (enabled.length === 0) return found;
  return [...found, ...down(await readSwarmAddons(deps, plan, { services }))];
}
