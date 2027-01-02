/**
 * What is left before a device can use what `opscrew vpn grant` gave it (#750): the provision with
 * the keys it needs, its change request, the deploy with its short restart, and the tunnel.
 */
import { posix } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  activeEdgeProvider,
  CICD_HOSTS,
  type DeployPlan,
  isCloudProvider,
  releasedByUser,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { providerProfile } from "../providers";
import { createdTarget } from "../provision/created";
import type { NetworkServer } from "../provision/network";
import { extraCloudProviders } from "../shared/servers";
import {
  dockerShell,
  isPublished,
  type PublishedPort,
  readPublishedPorts,
} from "../status/servers";
import { closedWireGuardPorts } from "./closed-ports";
import { VPN_PHASE } from "./servers";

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
  /**
   * The device's line in the service's environment, for a service that declares the login there:
   * provision stores it and a deploy brings it to the server.
   */
  declared?: string;
  /** What its container must publish on the server's private address; none for a native page. */
  publishes?: PublishedPort;
}

/**
 * What the server says is missing; undefined when it can't be read, whatever the reason: the grant
 * is made by then, and a failed read must not hide its password.
 */
async function missingOnServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: Pick<NetworkServer, "name" | "remote" | "facts">,
  left: GrantLeft,
): Promise<{ publishing: boolean; settings: boolean } | undefined> {
  const { publishes, declared, name } = left;
  if (publishes === undefined && declared === undefined) {
    return { publishing: false, settings: false };
  }
  const app = plan.app.name;
  const docker = dockerShell(server.remote, server.facts.privilege === "sudo");
  deps.reporter.step(`Reading what server ${server.name} runs of ${name} (read-only)`);
  try {
    const published = await readPublishedPorts(docker, app);
    const settings = declared !== undefined && !(await declares(docker, app, name, declared));
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the ports the app's containers publish (read-only)",
      phase: VPN_PHASE,
      target: `server ${server.name}`,
      decision: "allow",
    });
    return {
      publishing: publishes !== undefined && !isPublished(published, publishes),
      settings,
    };
  } catch {
    return undefined;
  }
}

/**
 * Whether the running container of the app's service `service` has the login `line` in its
 * environment. The line (a password's SHA-256, never the password) goes on standard input and only
 * yes or no comes back, never the environment.
 * @throws OpsCrewError `COMMAND_FAILED` when the server can't say.
 */
async function declares(
  docker: RemoteExec,
  app: string,
  service: string,
  line: string,
): Promise<boolean> {
  const filters = [`project=${app}`, `service=${service}`, "oneoff=False"]
    .map((label) => `--filter label=com.docker.compose.${label}`)
    .join(" ");
  const result = await docker.run(
    [
      "IFS= read -r line",
      `ids=$(docker ps -q ${filters}) || exit 1`,
      'if [ -z "$ids" ]; then echo no; exit 0; fi',
      "env=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' $ids) || exit 1",
      `if printf '%s\\n' "$env" | grep -qF -e "$line"; then echo yes; else echo no; fi`,
    ].join("\n"),
    { timeoutMs: 30_000, input: `${line}\n` },
  );
  const answer = result.stdout.trim();
  if (result.exitCode === 0 && (answer === "yes" || answer === "no")) return answer === "yes";
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read the settings ${service} runs with (exit code ${result.exitCode}).`,
    { hint: "Check that the server is on and reachable over SSH, then try again." },
  );
}

/**
 * The steps left after the grant `left` on `server`, as a numbered list with the keys and the
 * restart they bring; undefined when nothing is left. The server says whether it publishes the
 * service and runs with the login, so a second device's grant before any deploy still lists them,
 * and a grant made again once all is deployed lists none; when the server can't be read, the text
 * says so. `flag` is the command's ` --env <name>`.
 */
export async function remainingSteps(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: Pick<NetworkServer, "name" | "remote" | "facts">,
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
  const missing = await missingOnServer(deps, plan, server, left);
  const { publishing, settings } = missing ?? { publishing: false, settings: false };
  const unread =
    missing === undefined
      ? `OpsCrew could not read what server ${server.name} runs, so it can't say whether ${name} still needs a deploy before device ${device} can ${left.use}: run \`opscrew status${flag}\`, which names what the server doesn't publish yet.`
      : undefined;
  const does = [
    ...(port === undefined
      ? []
      : [
          `opens the private network's port in the firewall (UDP ${port} on server ${server.name}, still closed)`,
        ]),
    ...(settings
      ? [
          `stores ${name}'s settings in ${git.displayName} with the device's login (only its password's SHA-256)`,
        ]
      : []),
    ...(publishing
      ? [`opens the ${noun} whose deploy publishes ${name} on its server's private address`]
      : []),
  ];
  if (does.length === 0) return unread;
  const steps = [
    `Run \`opscrew provision${flag}\`: it ${listText(does)}. Keys it needs: ${provisionKeys(plan)}; and any other key your last provision used.`,
  ];
  if (publishing || settings) {
    const deploy = releasedByUser(plan)
      ? publishing
        ? `Merge that ${noun}, update your checkout and run \`opscrew release${flag}\`.`
        : `Run \`opscrew release --again${flag}\`.`
      : publishing
        ? `Merge that ${noun}, which starts the deploy.`
        : `Run ${posix.basename(plan.cicd.workflowPath)} in ${CICD_HOSTS[plan.cicd.provider].pipeline} to deploy now, or wait for the next deploy.`;
    steps.push(`${deploy} It restarts ${left.restart}.`);
  }
  steps.push(`Turn device ${device}'s tunnel on.`);
  return [
    `Left to do before device ${device} can ${left.use}:`,
    ...steps.map((step, i) => `  ${i + 1}. ${step}`),
    ...(unread === undefined ? [] : [unread]),
  ].join("\n");
}
