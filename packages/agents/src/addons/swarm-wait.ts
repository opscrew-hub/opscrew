/**
 * Whether the add-ons' stacks that a run deployed on a Docker Swarm run (Feature 113, FR-11318), on
 * the user's own Swarm and in their Portainer alike. The app doesn't need them, so one that doesn't
 * is a warning, and the run goes on.
 */
import { errorText } from "@opscrew/core";
import { swarmAddonServices } from "@opscrew/iac-templates";
import type { PhaseDeps } from "../context";
import { type SwarmWait, waitSwarmHealthy } from "../own/swarm-stages";

/** An add-on stops and starts again until its settings are written (Headscale), so it gets longer. */
const ADDON_MINUTES = 3;

/** An add-on's stack that was deployed, and its file. */
export interface DeployedSwarmAddon {
  stack: string;
  compose: string;
}

/**
 * Waits up to 3 minutes until each service of `addons` runs with its new settings, and warns of each
 * stack that has one which doesn't. `where` says where to look at a stack.
 */
export async function warnOfDownSwarmAddons(
  deps: Pick<PhaseDeps, "reporter" | "redactor" | "clock">,
  addons: readonly DeployedSwarmAddon[],
  at: {
    state: (stack: string) => ReturnType<SwarmWait["state"]>;
    sleep: SwarmWait["sleep"];
    where: (stack: string) => string;
  },
): Promise<void> {
  if (addons.length === 0) return;
  deps.reporter.step(
    `Waiting until ${addons.map(({ stack }) => stack).join(", ")} ${addons.length === 1 ? "runs" : "run"} (up to ${ADDON_MINUTES} minutes)`,
  );
  await Promise.all(
    addons.map(async ({ stack, compose }) => {
      let read = false;
      const state = async () => {
        const services = await at.state(stack);
        read ||= services !== undefined;
        return services;
      };
      const down = await waitSwarmHealthy(
        { stack, clock: deps.clock, sleep: at.sleep, state },
        swarmAddonServices(compose),
        ADDON_MINUTES,
        true,
      ).catch(errorText);
      if (down === undefined) return;
      const trouble = read ? down : "OpsCrew couldn't see its services on the Swarm in time.";
      deps.reporter.warn(
        deps.redactor.redact(
          `The add-on stack ${stack} doesn't run whole. ${trouble} ${at.where(stack)} \`opscrew addon status\` shows later whether it runs. The rest of this run goes on.`,
        ),
      );
    }),
  );
}
