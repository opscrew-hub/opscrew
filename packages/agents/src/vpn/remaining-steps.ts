/**
 * What is left before a device can use what `opscrew vpn grant` gave it (#750): the provision with
 * the keys it needs, its change request, the deploy with its short restart, and the tunnel.
 */
import { posix } from "node:path";
import { listText } from "@opscrew/core";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  activeEdgeProvider,
  CICD_HOSTS,
  type DeployPlan,
  isCloudProvider,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { providerProfile } from "../providers";
import { createdTarget } from "../provision/created";
import { extraCloudProviders } from "../shared/servers";
import { closedWireGuardPorts } from "./closed-ports";
import type { networkServer } from "./servers";

/**
 * The environment variables `opscrew provision` reads its keys from for `plan`, each with whose key
 * it is; a server the user owns needs none.
 */
export function provisionKeys(plan: DeployPlan): string {
  const { provider } = plan.target;
  const main = createdTarget(plan)?.provider ?? (isCloudProvider(provider) ? provider : undefined);
  const clouds = [...(main === undefined ? [] : [main]), ...extraCloudProviders(plan, main)].map(
    (id) => {
      const { displayName, tokenVars, tokenMode } = providerProfile(id);
      return `${displayName}: ${tokenMode === "all" ? listText(tokenVars) : tokenVars.join(" or ")}`;
    },
  );
  const edge = activeEdgeProvider(plan);
  const edges = EDGE_PROVIDERS.filter(({ id }) => id === plan.dns.provider || id === edge).map(
    ({ displayName, credentials }) => `${displayName}: ${credentials.envVars.join(" or ")}`,
  );
  const git = gitPlatformByCicdProvider(plan.cicd.provider);
  const { envVars, cliCommand } = git.credentials;
  const signedIn = cliCommand === undefined ? "" : `, or \`${cliCommand}\` signed in`;
  return [...clouds, ...edges, `${git.displayName}: ${envVars.join(" or ")}${signedIn}`].join("; ");
}

/** What a grant still needs. */
export interface GrantLeft {
  device: string;
  /** The service or admin page granted. */
  name: string;
  /** What the device can't do yet: `sign in to db`. */
  use: string;
  /** What the deploy restarts, and what that means for the app. */
  restart: string;
  /** The service declares the device's login in its settings, which provision stores. */
  settings?: boolean;
  /** The deploy of provision's change request publishes it on its server's private address. */
  publishing: boolean;
}

/**
 * The steps left after the grant `left` on `server`, as a numbered list with the keys and the
 * restart they bring; undefined when the host plans did it all. `flag` is the command's
 * ` --env <name>`.
 */
export async function remainingSteps(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: Pick<Awaited<ReturnType<typeof networkServer>>, "name" | "remote">,
  left: GrantLeft,
  flag: string,
): Promise<string | undefined> {
  const { name, device } = left;
  const closed = await closedWireGuardPorts(deps, plan, {
    remote: async (asked) => (asked === server.name ? server.remote : undefined),
  });
  const port = closed.find((one) => one.server === server.name)?.port;
  const git = gitPlatformByCicdProvider(plan.cicd.provider);
  const noun = git.texts.changeRequestNoun;
  const does = [
    ...(port === undefined
      ? []
      : [
          `opens the private network's port in the firewall (UDP ${port} on server ${server.name}, still closed)`,
        ]),
    ...(left.settings === true
      ? [
          `stores ${name}'s settings in ${git.displayName} with the device's login (only its password's SHA-256)`,
        ]
      : []),
    ...(left.publishing
      ? [`opens the ${noun} whose deploy publishes ${name} on its server's private address`]
      : []),
  ];
  if (does.length === 0) return undefined;
  const steps = [
    `Run \`opscrew provision${flag}\`: it ${listText(does)}. Keys it needs: ${provisionKeys(plan)}; and any other key your last provision used.`,
  ];
  if (left.publishing || left.settings === true) {
    const deploy = left.publishing
      ? `Merge that ${noun}, which starts the deploy.`
      : `Run ${posix.basename(plan.cicd.workflowPath)} in ${CICD_HOSTS[plan.cicd.provider].pipeline} to deploy now, or wait for the next deploy.`;
    steps.push(`${deploy} It restarts ${left.restart}.`);
  }
  steps.push(`Turn device ${device}'s tunnel on.`);
  return [
    `Left to do before device ${device} can ${left.use}:`,
    ...steps.map((step, i) => `  ${i + 1}. ${step}`),
  ].join("\n");
}
