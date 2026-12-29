import { listText, upperFirst } from "@opscrew/core";
import {
  adminPortsOf,
  type DeployPlan,
  type PublicAdminPort,
  publicAdminPortsOf,
} from "@opscrew/plan-schema";
import { pageWords } from "../status/network";

/** How `page`'s public gate reads in prose (FR-12008). */
export function publicAdminPageGateWords(page: PublicAdminPort): string {
  if (page.public.cloudflareAccess !== undefined) {
    return `behind Cloudflare Access (${listText(page.public.cloudflareAccess.allowedEmails)})`;
  }
  return `limited to ${listText(page.public.allowedCidrs ?? [])}`;
}

/**
 * Plain-English approval notes for the plan's public admin pages (feature 120 wave 2, FR-12008):
 * every note names that it is an admin page, its HTTPS hostname, its gate, that its own port
 * stays closed to the internet (FR-12009), and that its login is the app's own. Empty when the
 * plan has no public admin pages.
 */
export function adminPageApprovalNotes(plan: Pick<DeployPlan, "adminPorts">): string[] {
  return publicAdminPortsOf(plan).map(
    (page) =>
      `Admin page "${page.name}" (TCP port ${page.port}): exposed publicly over HTTPS at https://${page.public.hostname} ${publicAdminPageGateWords(page)}. TCP port ${page.port} stays closed to the internet. Its login is the app's own, not one from OpsCrew.`,
  );
}

/**
 * What design says of the plan's admin pages (feature 120): one line each, with the devices that
 * may open it (or how to let one), and for a public page (wave 2, FR-12008) its HTTPS hostname,
 * gate and that its own port stays closed to the internet. `flags` is the command's ` --env <name>`.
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
    if (page.public !== undefined) {
      const publicPage = page as PublicAdminPort;
      const vpnSuffix =
        devices.length === 0
          ? ""
          : ` Over the private network, ${devices.length === 1 ? "device" : "devices"} ${listText(devices)} may also open it.`;
      return `${what} is public over HTTPS at https://${publicPage.public.hostname}, ${publicAdminPageGateWords(publicPage)}; TCP port ${page.port} stays closed to the internet.${vpnSuffix} Its login is the app's own, not one from OpsCrew.`;
    }
    return devices.length === 0
      ? `${what} is closed to everyone. \`opscrew vpn grant <device> ${page.name}${flags}\` lets one device open it over the private network.`
      : `${what} is open over the private network to ${devices.length === 1 ? "device" : "devices"} ${listText(devices)}, and to nobody else. Its login is the app's own, not one from OpsCrew.`;
  });
}
