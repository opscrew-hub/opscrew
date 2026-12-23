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
  // The autoscaler starts and stops a scaled worker's copies itself (100), as drift knows.
  const scaled = new Set((plan.scaling?.workerAutoscale?.workers ?? []).map((w) => w.worker));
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
      const up = runningServices.has("app");
      checks.push(
        checkResult(
          `server-${server}-web-copy`,
          `Web copy on server ${server} is running`,
          "high",
          up ? "pass" : "fail",
          up
            ? `The web copy (app) is running on server ${server}.`
            : `The web copy (app) is not running on server ${server}, so the load balancer cannot route traffic there.`,
          up
            ? {}
            : {
                remediation: `Run the deploy workflow (or check \`opscrew logs${flag}\` and \`opscrew status${flag}\`), then run \`opscrew verify${flag}\` again.`,
              },
        ),
      );
    }
    if (server !== APP_SERVER) {
      for (const worker of plan.processes.workers) {
        if (!worker.enabled || !(worker.servers?.includes(server) ?? false)) continue;
        const serviceName = worker.name;
        const up = runningServices.has(serviceName);
        const idle = !up && scaled.has(worker.name);
        checks.push(
          checkResult(
            `server-${server}-worker-${worker.name}`,
            `Worker copy ${worker.name} on server ${server} is running`,
            "high",
            up || idle ? "pass" : "fail",
            up
              ? `Worker copy ${worker.name} (${serviceName}) is running on server ${server}.`
              : idle
                ? `Worker copy ${worker.name} (${serviceName}) is not running on server ${server} now: scaling.workerAutoscale starts and stops it by its queue. \`opscrew status${flag}\` shows its copies.`
                : `Worker copy ${worker.name} (${serviceName}) is not running on server ${server}.`,
            up || idle
              ? {}
              : {
                  remediation: `Run the deploy workflow (or check \`opscrew logs${flag}\` and \`opscrew status${flag}\`), then run \`opscrew verify${flag}\` again.`,
                },
          ),
        );
      }
    }
  }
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
