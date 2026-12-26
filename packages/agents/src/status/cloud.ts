/**
 * What `status` shows of an app on AWS, Azure or Google Cloud (issue #531), read-only through the
 * cloud's own API: whether its compute runs, its address, and the managed services.
 */
import type { IacEngine, ManagedCloudStatusSummary } from "@opscrew/contracts";
import { listText, upperFirst } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudAppAt } from "../app-control/cloud";
import { runAwsStatus } from "../aws/operations";
import { runAzureStatus } from "../azure/operations";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { runGcpStatus } from "../gcp/operations";
import { appStopped, partName } from "../shared/cloud-parts";
import {
  isCloudHost,
  managedCloudName,
  managedDeployed,
  notReadText,
} from "../shared/managed-cloud";

/**
 * The lines on what of the app is off at its cloud (feature 110), and `stopped` when all of it is.
 * Nothing on an EC2 host, whose own marker says it, and nothing when the cloud didn't answer.
 */
async function stoppedLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  flag: string,
  engine?: IacEngine,
): Promise<{ lines: string[]; stopped?: { servers: string[] } }> {
  if (isCloudHost(plan)) return { lines: [] };
  const { connector, app } = await cloudAppAt(deps, plan, engine);
  const parts = await connector.appParts?.(app).catch(() => undefined);
  if (parts === undefined) return { lines: [] };
  const start = `opscrew start${flag}`;
  const left = parts.flatMap((part) =>
    part.left === undefined
      ? []
      : [
          `  ${upperFirst(partName(part))} is off, but ${part.left}. \`opscrew stop${flag}\` ends that too.`,
        ],
  );
  if (appStopped(parts)) {
    return {
      lines: [
        `The app: stopped. Start it with \`${start}\`.`,
        ...left,
        "  Site check: a failing site check is expected while the app is stopped, not a fault.",
      ],
      stopped: { servers: ["app"] },
    };
  }
  const off = parts.filter(({ state }) => state === "off");
  if (off.length === 0) return { lines: [] };
  return {
    lines: [
      `Not all of the app is on: ${listText(off.map(partName))} ${off.length === 1 ? "is" : "are"} stopped. \`${start}\` starts what is off.`,
      ...left,
    ],
  };
}

/**
 * The cloud's lines, with a note instead when its state isn't on this computer or it could not be
 * read. `cloud` is what the cloud answered; absent for a compute whose state OpsCrew doesn't read.
 */
export async function cloudStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine?: IacEngine,
): Promise<{
  lines: string[];
  cloud?: ManagedCloudStatusSummary;
  stopped?: { servers: string[] };
}> {
  const name = managedCloudName(plan.target.provider);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  if (!(await managedDeployed(deps.paths, plan))) {
    return {
      lines: [
        `${name}: this computer holds no state of the app's resources there, so OpsCrew read nothing. Run \`opscrew provision${flag}\` to set them up; when they exist already, run \`opscrew status${flag}\` on the computer that provisioned them.`,
      ],
    };
  }
  const input = { plan, ...(engine === undefined ? {} : { engine }) };
  try {
    deps.reporter.step(`Reading the app's state on ${name} (read-only)`);
    const read =
      plan.target.provider === "aws"
        ? await runAwsStatus(deps, input)
        : plan.target.provider === "azure"
          ? await runAzureStatus(deps, input)
          : await runGcpStatus(deps, input);
    const off = await stoppedLines(deps, plan, flag, engine);
    return {
      ...off,
      lines: [...off.lines, ...read.lines],
      ...(read.status === undefined ? {} : { cloud: read.status }),
    };
  } catch (error) {
    const why = notReadText(error, `opscrew status${flag}`);
    return { lines: [deps.redactor.redact(`OpsCrew could not read the app on ${name}. ${why}`)] };
  }
}
