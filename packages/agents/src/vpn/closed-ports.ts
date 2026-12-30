/**
 * The servers whose firewall doesn't let the private network's UDP port in yet (#750): the first
 * device of an app on a server OpsCrew created makes the network, and only the infrastructure plan
 * opens its port, so no device connects before it is applied.
 */
import { join } from "node:path";
import {
  probePrivilege,
  readServerFirewallNetworks,
  type ServerFirewallNetworksRecord,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import { IMAGES, rootMainFile, serverResourceAddress } from "@opscrew/iac-templates";
import { type DeployPlan, isMeshOnlyNetwork } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { plannedWireGuardPort } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import type { NetworkLink } from "../network";
import { hasPublicAddress } from "../network/endpoints";
import { findSavedPlan } from "../provision/plan-apply";
import { targetOf } from "../shared/servers";

/** A server whose firewall doesn't let the private network's port in. */
export interface ClosedPort {
  server: string;
  /** The UDP port. */
  port: number;
}

/** The text of `module "<name>" { … }` in a root module's `main.tf` as OpsCrew writes it. */
function moduleBlock(main: string, name: string): string | undefined {
  const lines = main.split(/\r?\n/);
  const start = lines.indexOf(`module "${name}" {`);
  if (start === -1) return undefined;
  const length = lines.slice(start).indexOf("}");
  return length === -1 ? undefined : lines.slice(start, start + length).join("\n");
}

/** The port `module` opens in `main.tf`, `""` for none; undefined when the file doesn't say. */
function writtenPort(main: string | undefined, module: string): string | undefined {
  const block = main === undefined ? undefined : moduleBlock(main, module);
  if (block === undefined) return undefined;
  return /^\s*wireguard_port\s*=\s*(\d+)\s*$/m.exec(block)?.[1] ?? "";
}

/** The firewall's record on a server whose provider has none (Kamatera); `"unread"` when it fails. */
async function firewallRecord(
  remote: () => Promise<RemoteExec | undefined>,
): Promise<ServerFirewallNetworksRecord | undefined | "unread"> {
  try {
    const shell = await remote();
    if (shell === undefined) return "unread";
    const privilege = await probePrivilege(shell);
    if (privilege === "none" || privilege === "sudo-password") return "unread";
    return await readServerFirewallNetworks(shell, privilege, IMAGES.caddy.ref);
  } catch {
    return "unread";
  }
}

/**
 * The servers a device connects to whose firewall doesn't let their WireGuard port in, as far as
 * this computer can tell; only servers OpsCrew created have such a firewall. For each server, the
 * first of these that says decides:
 * - a device's handshake with it (`links`): the port is open;
 * - on a provider whose firewall runs on the server, the firewall's record there, read as root;
 * - the infrastructure plan applied last from this computer (`deployment.lastPlanHash`);
 * - the infrastructure files in the checkout.
 *
 * When none says, or the server's record can't be read, nothing is claimed. `created` says that
 * this very run made the network, which no applied plan can have.
 */
export async function closedWireGuardPorts(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  from: {
    links?: readonly NetworkLink[];
    created?: boolean;
    remote: (server: string) => Promise<RemoteExec | undefined>;
  },
): Promise<ClosedPort[]> {
  const network = plan.network;
  if (network === undefined || isMeshOnlyNetwork(network)) return [];
  const hash = plan.deployment.lastPlanHash;
  // A damaged saved plan says nothing here; the commands that need it refuse it.
  const applied =
    hash === undefined
      ? undefined
      : await findSavedPlan(deps.paths.files.plansDir, hash).catch(() => undefined);
  const main = await readTextIfExists(join(deps.paths.root, rootMainFile(plan)));
  const closed: ClosedPort[] = [];
  for (const { name, port } of network.members) {
    const provider = targetOf(plan, name)?.provider;
    const module = /^module\.([^.]+)\./.exec(serverResourceAddress(plan, name) ?? "")?.[1];
    if (provider === undefined || module === undefined || !hasPublicAddress(plan, name)) continue;
    if (from.created !== true) {
      const met = from.links?.some(
        (link) =>
          link.from === name && link.kind === "device" && link.handshakeAgeSeconds !== undefined,
      );
      if (met === true) continue;
      const record =
        cloudProvider(provider).texts.secops.firewallCheck === "server"
          ? await firewallRecord(() => from.remote(name))
          : undefined;
      if (record === "unread") continue;
      const open =
        record !== undefined
          ? String(record.wireguardPort ?? "")
          : (plannedWireGuardPort(applied?.planJson, module) ?? writtenPort(main, module));
      if (open === undefined || open === String(port)) continue;
    }
    closed.push({ server: name, port });
  }
  return closed;
}

/** What to do about `closed`, in one sentence; `flag` is the command's ` --env <name>`. */
export function closedPortText(closed: readonly ClosedPort[], flag: string): string {
  const ports = closed.map(({ server, port }) => `UDP ${port} on server ${server}`);
  return `The firewall OpsCrew made doesn't let the private network's ${closed.length === 1 ? "port" : "ports"} in yet (${listText(ports)}), so no device connects there: run \`opscrew provision${flag}\`, which shows the plan that opens ${closed.length === 1 ? "it" : "them"}, before turning the tunnel on.`;
}
