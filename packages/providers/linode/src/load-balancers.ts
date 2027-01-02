import type { LoadBalancerApi } from "@opscrew/contracts";
import type { LinodeClient } from "./client";

/**
 * Akamai Cloud's NodeBalancers: each target's last check as Linode reports it, and which Linodes can
 * get the private address a NodeBalancer reaches them on. The certificate isn't here: Linode takes
 * it only with the port's configuration, in the infrastructure.
 */
export function linodeLoadBalancerApi(client: LinodeClient): LoadBalancerApi {
  return {
    async health(loadBalancerId) {
      const checks = new Map<string, string>();
      for (const config of await client.listNodeBalancerConfigs(loadBalancerId)) {
        for (const node of await client.listNodeBalancerNodes(loadBalancerId, config.id)) {
          // One server behind two ports is healthy once both say so.
          if ((checks.get(node.address) ?? "UP") === "UP") checks.set(node.address, node.status);
        }
      }
      const targets = [...checks].map(([targetId, status]) => ({
        targetId,
        healthy: status === "UP",
        status,
      }));
      return {
        id: loadBalancerId,
        // A NodeBalancer has no state of its own: it works from the moment it exists.
        status: "active",
        allHealthy: targets.length > 0 && targets.every(({ healthy }) => healthy),
        targets,
      };
    },

    async joinRefusal(serverId) {
      const { interface_generation: kind } = await client.getInstance(serverId);
      if (kind !== undefined && kind !== null && kind !== "legacy_config") {
        return "It has Linode's newer kind of network interfaces, which can't have the private address a NodeBalancer needs, and Linode can't change a running Linode back. Give the app a new server (OpsCrew makes those with the kind that works), or set `scaling.loadBalancer.kind: edge`.";
      }
      const configs = await client.listInstanceConfigs(serverId);
      if (configs.some(({ helpers }) => helpers?.network === false)) {
        return "Network Helper is off in its configuration profile, so the Linode would not set its private address up. In Akamai Cloud Manager, open the Linode, then Configurations, edit the profile, turn on Auto-configure networking, and run the command again.";
      }
      return undefined;
    },
  };
}
