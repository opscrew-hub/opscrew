/** `opscrew logs` of an app on AWS, Azure or Google Cloud: the lines the cloud's log store keeps. */
import { OpsCrewError, plural } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { type CloudTarget, cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import { gameServices } from "../provision/docker-first-password";
import { managedCloudName } from "../shared/managed-cloud";
import { parseSince } from "./commands";
import { gameLineText, type LogRead, logRead, maskedLines, withoutOpenEnd } from "./lines";
import type { LogOptions } from "./read";
import { byTime } from "./targets";

/** The options `logs` has on a server only, with what each would do. */
function refuseServerOptions(plan: DeployPlan, options: LogOptions): void {
  const { logsByPart, logsConsole } = cloudOfPlan(plan);
  const byPart = logsByPart(plan.target as CloudTarget);
  const asked = [
    options.follow === true ? ["--follow", "follow new log lines"] : undefined,
    options.service !== undefined && !byPart
      ? ["--service", "pick one part's log lines"]
      : undefined,
    options.failed === true
      ? ["--failed", "show the kept lines of a new version that failed its checks"]
      : undefined,
  ].find((entry) => entry !== undefined);
  if (asked === undefined) return;
  const [option, what] = asked;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't ${what} on ${managedCloudName(plan.target.provider)}.`,
    {
      hint: `Read the app's latest lines without ${option}${byPart ? "" : `, or open ${logsConsole}`}.`,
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
  const since =
    options.since === undefined
      ? undefined
      : new Date(deps.clock.now().getTime() - parseSince(options.since) * 1000);
  const engine = await options.services?.engine?.(plan.infra.engine);
  const {
    store,
    lines: read,
    note,
  } = await cloudOfPlan(plan).logs(deps, {
    plan,
    limit: options.tail,
    ...(since === undefined ? {} : { since }),
    ...(options.service === undefined ? {} : { service: options.service }),
    ...(engine === undefined ? {} : { engine }),
  });
  // On a server, a line's stream is the Compose service that printed it.
  const games = await gameServices(deps, plan);
  const inOrder = read
    .map((line) => ({
      time: line.timestamp,
      service: line.stream,
      stream: "stdout" as const,
      text: gameLineText(games, line.stream, withoutOpenEnd(line.message, deps.redactor)),
    }))
    .sort(byTime);
  const lines = maskedLines(inOrder, deps.redactor.redact);
  return logRead(`${store}: ${plural(lines.length, "line")}${note}`, lines);
}
