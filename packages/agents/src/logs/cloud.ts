/** `opscrew logs` of an app on AWS, Azure or Google Cloud: the lines the cloud's log store keeps. */
import type { ManagedCloudLogLine } from "@opscrew/contracts";
import { OpsCrewError, plural } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { runAwsLogs } from "../aws";
import { runAzureLogs } from "../azure";
import type { PhaseDeps } from "../context";
import { runGcpLogs } from "../gcp";
import { managedCloudName } from "../shared/managed-cloud";
import { parseSince } from "./commands";
import { type LogRead, logRead, maskedLines } from "./lines";
import type { LogOptions } from "./read";
import { byTime } from "./targets";

/** Where each cloud's console shows what `logs` doesn't. */
const CONSOLE = {
  aws: "CloudWatch Logs in the AWS console",
  azure: "the Log Analytics workspace in the Azure portal",
  gcp: "Logs Explorer in the Google Cloud console",
} as const;

/** Whether the app is on a virtual machine at Azure, which is asked itself for its lines. */
const onAzureServer = ({ target }: DeployPlan) =>
  target.provider === "azure" && target.compute === "vm-compose";

/** The options `logs` has on a server only, with what each would do. */
function refuseServerOptions(plan: DeployPlan, options: LogOptions): void {
  const asked = [
    options.follow === true ? ["--follow", "follow new log lines"] : undefined,
    options.service !== undefined && !onAzureServer(plan)
      ? ["--service", "pick one part's log lines"]
      : undefined,
    options.failed === true
      ? ["--failed", "show the kept lines of a new version that failed its checks"]
      : undefined,
  ].find((entry) => entry !== undefined);
  if (asked === undefined) return;
  const [option, what] = asked;
  const { provider } = plan.target;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't ${what} on ${managedCloudName(provider)}.`,
    {
      hint: `Read the app's latest lines without ${option}${onAzureServer(plan) ? "" : `, or open ${CONSOLE[provider as keyof typeof CONSOLE]}`}.`,
    },
  );
}

/**
 * The app's latest lines from the cloud's log store, oldest first.
 * @throws OpsCrewError `INVALID_INPUT` for an option that only a server has, or a bad `--since`.
 */
export async function cloudLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: LogOptions & { tail: number },
): Promise<LogRead> {
  refuseServerOptions(plan, options);
  const input = {
    plan,
    limit: options.tail,
    ...(options.since === undefined
      ? {}
      : { since: new Date(deps.clock.now().getTime() - parseSince(options.since) * 1000) }),
  };
  const engine = await options.services?.engine?.(plan.infra.engine);
  const own = { ...input, ...(engine === undefined ? {} : { engine }) };
  let store: string;
  let note = "";
  let read: readonly ManagedCloudLogLine[];
  if (plan.target.provider === "aws") {
    const { logGroup, lines } = await runAwsLogs(deps, input);
    [store, read] = [`CloudWatch Logs (${logGroup})`, lines];
  } else if (plan.target.provider === "azure") {
    const { workspaceId, server, lines } = await runAzureLogs(deps, {
      ...own,
      ...(options.service === undefined ? {} : { service: options.service }),
    });
    [store, read] = [
      server === undefined ? `Azure Log Analytics (${workspaceId})` : `The server ${server}`,
      lines,
    ];
    if (server !== undefined) {
      note =
        ". Azure gives back 4 KB of a server's answer at most, so these are the newest lines that fit in it; --service shows one part's.";
    }
  } else {
    const { serviceName, lines } = await runGcpLogs(deps, own);
    [store, read] = [`Google Cloud Logging (${serviceName})`, lines];
    if (plan.target.provider === "gcp" && plan.target.compute === "compute-engine") {
      note =
        lines.length === 0
          ? ". The app's server sends its lines there once a minute, after an `opscrew provision` that lets it and a deploy that sets it up."
          : ". The app's server sends its lines there once a minute, so the last ones can be about a minute late.";
    }
  }
  const inOrder = read
    .map((line) => ({
      time: line.timestamp,
      service: line.stream,
      stream: "stdout" as const,
      text: line.message,
    }))
    .sort(byTime);
  const lines = maskedLines(inOrder, deps.redactor.redact);
  return logRead(`${store}: ${plural(lines.length, "line")}${note}`, lines);
}
