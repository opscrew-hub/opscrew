/**
 * `verify`'s checks of an app's servers and private network (feature 018, US2, FR-1811): every
 * server answers over SSH, every link between the servers is up, and every port that should be
 * published on a private address is. Each failure names the server and the next step. Read-only.
 */
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError } from "@opscrew/core";
import { publishedOnNetwork } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, webServers, workerServers } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import type { ReadNetworkServices } from "../network";
import {
  type AutoscalerLog,
  copyIntent,
  leastCopies,
  otherReleaseText,
  planScalesCopies,
  readAutoscalerLog,
  readRelease,
  releaseServers,
  SAME_RELEASE_STEP,
  scaledCopies,
} from "../scaling/copies";
import { checkResult } from "../shared";
import { createdCopiesLeftOut } from "../shared/created-copies";
import { HostKeyStop } from "../shared/host-keys";
import { appServers } from "../shared/servers";
import { handshakeText, notReadText, serviceWords } from "../status/network";
import {
  isPublished,
  readLinks,
  readServerContainers,
  type ServerContainers,
  serverShell,
} from "../status/servers";

/**
 * The checks of every server of a plan with a private network; none without one. `remote` and
 * `network` replace the shells and the WireGuard read in tests; `flag` is the commands'
 * ` --env <name>`.
 */
export async function serverChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    remote?: (host: string) => RemoteExec;
    network?: ReadNetworkServices;
    flag: string;
    /** `opscrew maintenance on` keeps the app closed, so none of its copies and workers runs (107). */
    closed?: boolean;
  },
): Promise<CheckResult[]> {
  const network = plan.network;
  if (network === undefined) return [];
  const { flag } = options;
  const checks: CheckResult[] = [];
  const onDemand = createdCopiesLeftOut(plan, "`opscrew verify` doesn't check");
  if (onDemand !== undefined) {
    checks.push(checkResult("servers-on-demand", "Servers on demand", "info", "skip", onDemand));
  }
  // The autoscaler starts and stops the copies it scales (100): its own state says which must run.
  let autoscaler: AutoscalerLog | undefined;
  let autoscalerError: string | undefined;
  if (planScalesCopies(plan)) {
    try {
      const { docker } = await serverShell(deps, plan, APP_SERVER, options);
      autoscaler = await readAutoscalerLog(deps, plan, docker);
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      autoscalerError = errorText(error);
    }
  }
  /** The services that run on each server; a server that didn't answer has none. */
  const running = new Map<string, ReadonlySet<string>>();
  /** True when fewer copies of `service` run than the recipe's least; a silent server's may run. */
  const tooFew = (service: string) => {
    const servers =
      service === APP_SERVER
        ? webServers(plan)
        : plan.processes.workers.filter((w) => w.name === service).flatMap(workerServers);
    const up = servers.filter((name) => running.get(name)?.has(service) ?? true);
    return up.length < leastCopies(plan, service);
  };
  const copyCheck = (
    ids: { id: string; title: string },
    copy: { server: string; service: string; subject: string; stoppedEffect: string; up: boolean },
  ): CheckResult => {
    const { server, service, subject, up } = copy;
    const { id, title } = ids;
    if (up) {
      return checkResult(id, title, "high", "pass", `${subject} is running on server ${server}.`);
    }
    if (options.closed === true) {
      return checkResult(
        id,
        title,
        "high",
        "skip",
        `${subject} is stopped on server ${server}: the app is closed for maintenance.`,
      );
    }
    const intent = copyIntent(plan, autoscaler, service, server);
    const alert = autoscaler?.controller?.openAlert;
    const scaled = intent !== "not-scaled" && intent !== "not-installed";
    if (scaled && autoscaler?.held === true) {
      return checkResult(
        id,
        title,
        "high",
        "warn",
        `${subject} is not running on server ${server}: the app is stopped on purpose, or held for a restore, a rotation, a move, a promotion or a pull request that turns encryption on, and its copies wait with it.`,
        {
          remediation: `Run \`opscrew status${flag}\` to see which. If you stopped the app, \`opscrew start${flag}\` starts it again.`,
        },
      );
    }
    const few = tooFew(service);
    if (scaled && (alert !== undefined || intent === "gone" || few)) {
      const why =
        alert !== undefined
          ? `, and autoscaling has an open alert since ${formatUtc(alert.time)}: "${deps.redactor.redact(alert.reason)}"`
          : intent === "gone"
            ? ", and autoscaling started it and never stopped it, so it stopped by itself."
            : ".";
      const least = leastCopies(plan, service);
      return checkResult(
        id,
        title,
        "high",
        few ? "fail" : "warn",
        `${subject} is not running on server ${server}${why}${few ? ` Fewer copies run than the ${least} the recipe keeps at least.` : ""}`,
        {
          remediation: `Look at \`opscrew status${flag}\` and \`opscrew logs${flag}\` for why the copy doesn't run, then run \`opscrew verify${flag}\` again.`,
        },
      );
    }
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
      `${subject} is not running on server ${server}${intent === "run" ? ", although autoscaling wants it to run" : ""}${copy.stoppedEffect}.${intent === "not-installed" ? " Autoscaling isn't installed on server app, so every copy must run." : ""}`,
      {
        remediation: `${intent === "not-installed" ? `Run \`opscrew provision${flag}\` and approve the autoscaling to install it, or run` : "Run"} the deploy workflow (or check \`opscrew logs${flag}\` and \`opscrew status${flag}\`), then run \`opscrew verify${flag}\` again.`,
      },
    );
  };
  const scaledWorkers = scaledCopies(plan);
  const withRelease = releaseServers(plan);
  const releases = new Map<string, string | undefined>();
  const unreachable = new Set<string>();
  /** Each server's containers, all of them read before a copy is judged; else why they weren't. */
  const reads = new Map<string, ServerContainers | { error: string }>();
  for (const server of appServers(plan)) {
    deps.reporter.step(`Checking server ${server} over SSH (read-only)`);
    try {
      const { docker } = await serverShell(deps, plan, server, options);
      const read = await readServerContainers(docker, plan.app.name);
      if (withRelease.length > 0 && [APP_SERVER, ...withRelease].includes(server)) {
        releases.set(server, await readRelease(docker, plan));
      }
      running.set(server, read.services);
      reads.set(server, read);
    } catch (error) {
      if (!isUserFacingError(error) || error instanceof HostKeyStop) throw error;
      unreachable.add(server);
      reads.set(server, { error: errorText(error) });
    }
  }
  for (const [server, read] of reads) {
    const reachable = {
      id: `server-${server}-reachable`,
      title: `Server ${server} answers over SSH`,
    };
    if ("error" in read) {
      checks.push(
        checkResult(
          reachable.id,
          reachable.title,
          "high",
          "fail",
          `OpsCrew could not read server ${server} over SSH. ${read.error}`,
          {
            remediation: `Check that server ${server} is on and that this computer reaches it over SSH (\`opscrew status${flag}\` reads every server), then run \`opscrew verify${flag}\` again.`,
          },
        ),
      );
      continue;
    }
    const { published, services: runningServices } = read;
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
    for (const worker of plan.processes.workers) {
      // On `app` only a scaled worker's copy, which counts toward the least that must run.
      const here =
        server === APP_SERVER
          ? scaledWorkers.has(worker.name) && autoscaler?.held !== true
          : (worker.servers?.includes(server) ?? false);
      if (worker.enabled && here) {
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
