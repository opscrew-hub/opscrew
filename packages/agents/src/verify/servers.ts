/**
 * `verify`'s checks of an app's servers and private network (feature 018, US2, FR-1811): every
 * server answers over SSH, every link between the servers is up, and every port that should be
 * published on a private address is. Each failure names the server and the next step. Read-only.
 */
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError } from "@opscrew/core";
import { publishedOnNetwork } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ReadNetworkServices } from "../network";
import {
  copyIntent,
  otherReleaseText,
  planScalesCopies,
  readAutoscaler,
  readRelease,
  releaseServers,
  SAME_RELEASE_STEP,
} from "../scaling/copies";
import { checkResult } from "../shared";
import { appServers } from "../shared/servers";
import { handshakeText, notReadText, serviceWords } from "../status/network";
import { isPublished, readLinks, readServerContainers, serverShell } from "../status/servers";

/**
 * The checks of every server of a plan with a private network; none without one. `remote` and
 * `network` replace the shells and the WireGuard read in tests; `flag` is the commands'
 * ` --env <name>`.
 */
export async function serverChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { remote?: (host: string) => RemoteExec; network?: ReadNetworkServices; flag: string },
): Promise<CheckResult[]> {
  const network = plan.network;
  if (network === undefined) return [];
  const { flag } = options;
  const checks: CheckResult[] = [];
  // The autoscaler starts and stops the copies it scales (100): its own state says which must run.
  let autoscaler: Awaited<ReturnType<typeof readAutoscaler>>;
  let autoscalerError: string | undefined;
  if (planScalesCopies(plan)) {
    try {
      const { docker } = await serverShell(deps, plan, APP_SERVER, options);
      autoscaler = await readAutoscaler(deps, plan, docker);
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      autoscalerError = errorText(error);
    }
  }
  const copyCheck = (
    ids: { id: string; title: string },
    copy: { server: string; service: string; subject: string; stoppedEffect: string; up: boolean },
  ): CheckResult => {
    const { server, service, subject, up } = copy;
    const { id, title } = ids;
    if (up) {
      return checkResult(id, title, "high", "pass", `${subject} is running on server ${server}.`);
    }
    const intent = copyIntent(plan, autoscaler, service, server);
    if (intent === "stopped") {
      return checkResult(
        id,
        title,
        "high",
        "pass",
        `${subject} is stopped on server ${server} because autoscaling doesn't need it now. \`opscrew status${flag}\` shows the copies that run.`,
      );
    }
    if (intent === "unknown") {
      return checkResult(
        id,
        title,
        "high",
        "warn",
        `${subject} is not running on server ${server}. Autoscaling may have stopped it on purpose, but OpsCrew could not tell: ${autoscalerError ?? "the autoscaler on server app has not reported this copy yet."}`,
        {
          remediation: `Run \`opscrew status${flag}\` to see the autoscaler, wait two minutes when it was just installed, then run \`opscrew verify${flag}\` again.`,
        },
      );
    }
    return checkResult(
      id,
      title,
      "high",
      "fail",
      `${subject} is not running on server ${server}${intent === "run" ? ", although autoscaling wants it to run" : ""}${copy.stoppedEffect}.`,
      {
        remediation: `Run the deploy workflow (or check \`opscrew logs${flag}\` and \`opscrew status${flag}\`), then run \`opscrew verify${flag}\` again.`,
      },
    );
  };
  const withRelease = releaseServers(plan);
  const releases = new Map<string, string | undefined>();
  const unreachable = new Set<string>();
  for (const server of appServers(plan)) {
    deps.reporter.step(`Checking server ${server} over SSH (read-only)`);
    const reachable = {
      id: `server-${server}-reachable`,
      title: `Server ${server} answers over SSH`,
    };
    let published: Awaited<ReturnType<typeof readServerContainers>>["published"];
    let runningServices: Set<string>;
    try {
      const { docker } = await serverShell(deps, plan, server, options);
      const read = await readServerContainers(docker, plan.app.name);
      published = read.published;
      runningServices = read.services;
      if (withRelease.length > 0 && [APP_SERVER, ...withRelease].includes(server)) {
        releases.set(server, await readRelease(docker, plan));
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      unreachable.add(server);
      checks.push(
        checkResult(
          reachable.id,
          reachable.title,
          "high",
          "fail",
          `OpsCrew could not read server ${server} over SSH. ${errorText(error)}`,
          {
            remediation: `Check that server ${server} is on and that this computer reaches it over SSH (\`opscrew status${flag}\` reads every server), then run \`opscrew verify${flag}\` again.`,
          },
        ),
      );
      continue;
    }
    checks.push(
      checkResult(reachable.id, reachable.title, "high", "pass", `Server ${server} answers.`),
    );
    for (const expected of publishedOnNetwork(plan, server)) {
      const what = serviceWords(plan, expected.service);
      const where = `${expected.address}:${expected.port}`;
      const found = isPublished(published, expected);
      checks.push(
        checkResult(
          `server-${server}-${expected.service}-published`,
          `${what} on server ${server} is published on its private address`,
          "high",
          found ? "pass" : "fail",
          found
            ? `${what} on server ${server} is published on ${where}.`
            : `${what} on server ${server} is not published on its private address ${where}, so ${server === APP_SERVER ? "the devices granted it" : "the app"} can't reach it.`,
          found
            ? {}
            : {
                remediation: `Run \`opscrew provision${flag}\` to fix it, then \`opscrew verify${flag}\` again.`,
              },
        ),
      );
    }
    if (server !== APP_SERVER && (plan.app.servers?.includes(server) ?? false)) {
      checks.push(
        copyCheck(
          {
            id: `server-${server}-web-copy`,
            title: `Web copy on server ${server} is running`,
          },
          {
            server,
            service: "app",
            subject: "The web copy (app)",
            stoppedEffect: ", so the load balancer cannot route traffic there",
            up: runningServices.has("app"),
          },
        ),
      );
    }
    if (server !== APP_SERVER) {
      for (const worker of plan.processes.workers) {
        if (!worker.enabled || !(worker.servers?.includes(server) ?? false)) continue;
        checks.push(
          copyCheck(
            {
              id: `server-${server}-worker-${worker.name}`,
              title: `Worker copy ${worker.name} on server ${server} is running`,
            },
            {
              server,
              service: worker.name,
              subject: `Worker copy ${worker.name} (${worker.name})`,
              stoppedEffect: "",
              up: runningServices.has(worker.name),
            },
          ),
        );
      }
    }
  }
  checks.push(...releaseChecks(withRelease, releases, flag));
  const devices = new Set(network.devices.map((device) => device.name));
  const links = await readLinks(deps, plan, options, options.network);
  for (const link of links) {
    if (devices.has(link.to) || unreachable.has(link.from)) continue;
    const id = `link-${link.from}-${link.to}`;
    const title = `The private link from server ${link.from} to server ${link.to} is up`;
    const port = network.members.find((m) => m.name === link.to)?.port;
    if (link.reason === "no-root") {
      checks.push(
        checkResult(id, title, "medium", "warn", `${notReadText(link)}.`, {
          remediation: `Give the login OpsCrew uses on server ${link.from} passwordless sudo, then run \`opscrew verify${flag}\` again.`,
        }),
      );
    } else if (link.reason === "unreachable") {
      checks.push(
        checkResult(
          id,
          title,
          "high",
          "fail",
          `OpsCrew could not read the private network on server ${link.from}: its WireGuard interface may be down.`,
          {
            remediation: `Run \`opscrew provision${flag}\`: it shows the network's host plan for server ${link.from} and sets the network up again.`,
          },
        ),
      );
    } else {
      checks.push(
        checkResult(
          id,
          title,
          "high",
          link.up ? "pass" : "fail",
          `The private link from server ${link.from} to server ${link.to} is ${link.up ? "up" : "down"} (${handshakeText(link)}).`,
          link.up
            ? {}
            : {
                remediation: `Check that server ${link.to} is on and that its firewall and its provider's let WireGuard's UDP port ${port} in, then run \`opscrew provision${flag}\`: it shows the network's host plans and sets them up again.`,
              },
        ),
      );
    }
  }
  return checks;
}

/**
 * Whether every server with a copy holds the release `app` has: a deploy that stopped halfway
 * leaves users on two versions. A release that can't be read is said, never passed.
 */
function releaseChecks(
  servers: readonly string[],
  releases: ReadonlyMap<string, string | undefined>,
  flag: string,
): CheckResult[] {
  // A server that didn't answer at all already failed its own check.
  if (!releases.has(APP_SERVER)) return [];
  const app = releases.get(APP_SERVER);
  return servers.flatMap((server) => {
    if (!releases.has(server)) return [];
    const id = `server-${server}-release`;
    const title = `Server ${server} has the same release as server ${APP_SERVER}`;
    const copy = releases.get(server);
    if (app === undefined || copy === undefined) {
      const unread = [
        ...(app === undefined ? [APP_SERVER] : []),
        ...(copy === undefined ? [server] : []),
      ];
      return checkResult(
        id,
        title,
        "medium",
        "warn",
        `OpsCrew could not read which release of the app server ${unread.join(" and server ")} has, so it can't compare them.`,
        {
          remediation: `${SAME_RELEASE_STEP} Then run \`opscrew verify${flag}\` again.`,
        },
      );
    }
    return app === copy
      ? checkResult(id, title, "medium", "pass", `Server ${server} has the same release.`)
      : checkResult(id, title, "medium", "warn", `${otherReleaseText(server, copy, app)}.`, {
          remediation: `${SAME_RELEASE_STEP} Then run \`opscrew verify${flag}\` again.`,
        });
  });
}
