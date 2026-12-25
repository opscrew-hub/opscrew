import type { ManagedCloudProcesses } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { supercronicAdd } from "../docker/stacks";
import { processServices, supercronicArch } from "../workflow/shared";
import { crontab, renderProcesses, STACK_CRONTAB } from "./components";
import { composeLiteral } from "./services";

/**
 * The plan's workers and cron service for the app's Compose project on a managed cloud's server
 * (feature 110), as on a server OpsCrew created ({@link renderProcesses}), without what the cloud's
 * own deploy gives each of them: the image and the app's settings. They share the project's one
 * network with the app. Undefined without an enabled worker or job.
 * @throws OpsCrewError `INVALID_INPUT` for a job on a route that the image has no tool to call.
 */
export function cloudProcesses(plan: DeployPlan): ManagedCloudProcesses | undefined {
  const names = processServices(plan);
  if (names.length === 0) return undefined;
  const rendered = renderProcesses(plan, {
    image: "",
    environment: () => ({}),
    dependsOn: {},
    crontab: { configs: [STACK_CRONTAB] },
  });
  const arch = supercronicArch(plan);
  return {
    services: Object.fromEntries(
      Object.entries(rendered).map(([name, service]) => {
        const { image: _image, networks: _networks, ...rest } = service as Record<string, unknown>;
        return [name, rest];
      }),
    ),
    // Inline, as in a Portainer stack: a file of root's on the server is unreadable for the user
    // the image runs as.
    configs:
      arch === undefined
        ? {}
        : { [STACK_CRONTAB.source]: { content: composeLiteral(crontab(plan)) } },
    imageLines: arch === undefined ? [] : [supercronicAdd(arch)],
  };
}
