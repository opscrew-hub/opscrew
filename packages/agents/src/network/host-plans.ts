import {
  type HostFacts,
  type HostPlan,
  planMeshNetworkFilter,
  planNetwork,
  planPublicSsh,
  planTailscaleMesh,
} from "@opscrew/connector-ssh-host";
import { defaultMeshServerTag } from "@opscrew/iac-templates";
import { type DeployPlan, networkSshInterface } from "@opscrew/plan-schema";
import { serverNetworkInputs } from "./inputs";
import {
  hasNativePage,
  meshNetworkFilterParams,
  nativePageRules,
  networkSteps,
  type ServerNetworkFacts,
} from "./steps";

/**
 * The private network's host plan of the server `name` (`planNetwork`), as provision and drift
 * plan it from the server's facts: its `network` step from `networkSteps` (peers with `endpoints`,
 * SSH let in on `sshPort`), whose `localPorts` are the TCP ports the app's services publish on its
 * private address, and its `network-filter` step for each port published there, the dashboards'
 * too on the app's server when it hosts this app `alone` (`serverNetworkInputs`). The granted admin
 * pages of a game that runs without Docker get its `admin-ports` step (`nativePageRules`, 120).
 * @throws Error when the plan has no network or the server is not on it.
 */
export function networkHostPlan(
  plan: DeployPlan,
  name: string,
  facts: HostFacts,
  input: Pick<ServerNetworkFacts, "endpoints" | "sshPort" | "presharedPeers"> & {
    alone: boolean;
    /** The plan only takes access away (`planNetwork`). */
    closing?: boolean | undefined;
    /** Peers that left the server on purpose (`removedPeers`). */
    removedPeers?: readonly string[];
  },
  command: string,
): HostPlan {
  const { published, localPorts } = serverNetworkInputs(plan, name, input.alone);
  const steps = networkSteps(plan, name, {
    endpoints: input.endpoints,
    wireguardInterfaces: facts.wireguardInterfaces,
    published,
    sshPort: input.sshPort,
    ...(input.presharedPeers !== undefined ? { presharedPeers: input.presharedPeers } : {}),
  });
  // A server on demand (100) is a peer the keys' names don't tell apart from one that left.
  const removed = (input.removedPeers ?? []).filter(
    (peer) => !steps.network.peers.some((linked) => linked.name === peer),
  );
  return planNetwork(
    facts,
    {
      app: plan.app.name,
      network: {
        ...steps.network,
        localPorts,
        ...(removed.length === 0 ? {} : { removedPeers: removed }),
      },
      filter: steps.filter,
      // A game's last grant went and the server's rules couldn't be read: its script looks for them.
      adminPorts:
        nativePageRules(plan, name) ??
        (input.closing === true && facts.network === null && hasNativePage(plan, name)
          ? []
          : undefined),
      closing: input.closing,
    },
    command,
  );
}

/**
 * Host-side `network-filter` plan on `tailscale0` for a mesh-only server (feature 056): admits
 * only the app's own mesh nodes to server-to-server ports and only OpsCrew-recorded operator
 * devices to operator ports, with zero WireGuard steps.
 */
export function meshNetworkFilterHostPlan(
  plan: DeployPlan,
  name: string,
  facts: HostFacts,
  input: { alone: boolean },
  command: string,
): HostPlan {
  // Always include the server's planned ports when building the `network-filter` itself, even
  // before `node.filtered` is recorded as true, so the filter installs the exact allow-list first.
  const { published } = serverNetworkInputs(plan, name, input.alone, {
    includeUnfilteredMesh: true,
  });
  const filter = meshNetworkFilterParams(plan, name, published);
  return planMeshNetworkFilter(facts, { app: plan.app.name, filter }, command);
}

/**
 * The `public-ssh` host plan of the server `name` (`planPublicSsh`) on its network interface:
 * public SSH on `sshPort` closed, or opened (`open`) to `allowedCidrs`.
 * @throws Error when the server is not on the plan's private network.
 */
export function publicSshHostPlan(
  plan: Pick<DeployPlan, "app" | "network">,
  name: string,
  facts: HostFacts,
  input: {
    open: boolean;
    allowedCidrs: string[];
    sshPort: number;
    /** The server is one OpsCrew created (not the user's own). */
    cloudServer: boolean;
    command: string;
  },
): HostPlan {
  const member = plan.network?.members.find((m) => m.name === name);
  if (member === undefined && plan.network?.mesh === undefined) {
    throw new Error(`Server "${name}" is not on the private network.`);
  }
  const { open, allowedCidrs, sshPort, cloudServer, command } = input;
  return planPublicSsh(
    facts,
    {
      app: plan.app.name,
      publicSsh: {
        open,
        interface: networkSshInterface(plan.network, member),
        allowedCidrs,
        sshPort,
        cloudServer,
      },
    },
    command,
  );
}

/**
 * The `tailscale-mesh` host plan of the server `name` (`planTailscaleMesh`, feature 056): joins
 * (or leaves, with `remove: true`) the Tailscale or self-hosted Headscale mesh configured in
 * `plan.network.mesh`. Holds zero secrets: the pre-auth key is supplied only at apply time on stdin.
 * @throws Error when the plan has no `network.mesh` configured.
 */
export function tailscaleMeshHostPlan(
  plan: Pick<DeployPlan, "app" | "network">,
  name: string,
  facts: HostFacts,
  input: {
    sshPort: number;
    remove?: true;
    headscalePolicy?: string;
    headscalePolicyPath?: string;
  },
  command: string,
): HostPlan {
  const mesh = plan.network?.mesh;
  if (mesh === undefined) {
    throw new Error("The plan has no Tailscale or Headscale mesh network configured.");
  }
  const tags =
    mesh.tags !== undefined && mesh.tags.length > 0
      ? mesh.tags
      : [defaultMeshServerTag(plan.app.name)];
  return planTailscaleMesh(
    facts,
    {
      app: plan.app.name,
      mesh: {
        provider: mesh.provider,
        ...(mesh.provider === "headscale" ? { controlUrl: mesh.controlUrl } : {}),
        hostname: `${plan.app.name}-${name}`,
        tags,
        sshPort: input.sshPort,
        acceptDns: mesh.acceptDns ?? false,
        ...(input.remove === true ? { remove: true } : {}),
        ...(input.headscalePolicy !== undefined ? { headscalePolicy: input.headscalePolicy } : {}),
        ...(input.headscalePolicyPath !== undefined
          ? { headscalePolicyPath: input.headscalePolicyPath }
          : {}),
      },
    },
    command,
  );
}
