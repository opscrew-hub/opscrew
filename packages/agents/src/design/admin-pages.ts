import { listText, upperFirst } from "@opscrew/core";
import { adminPortsOf, type DeployPlan } from "@opscrew/plan-schema";
import { pageWords } from "../status/network";

/**
 * What design says of the plan's admin pages (feature 120): one line each, with the devices that
 * may open it, or how to let one. `flags` is the command's ` --env <name>`.
 */
export function adminPageLines(
  plan: Pick<DeployPlan, "adminPorts" | "network">,
  flags: string,
): string[] {
  return adminPortsOf(plan).map((page) => {
    const devices = (plan.network?.grants ?? [])
      .filter((grant) => grant.service === page.name)
      .map((grant) => grant.device);
    const what = upperFirst(pageWords(page));
    return devices.length === 0
      ? `${what} is closed to everyone. \`opscrew vpn grant <device> ${page.name}${flags}\` lets one device open it over the private network.`
      : `${what} is open over the private network to ${devices.length === 1 ? "device" : "devices"} ${listText(devices)}, and to nobody else. Its login is the app's own, not one from OpsCrew.`;
  });
}
