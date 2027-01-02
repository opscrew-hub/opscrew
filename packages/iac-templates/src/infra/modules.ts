import type { ProviderSecOps, ProviderTerraform } from "@opscrew/contracts";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { MODULE_FILES as OWN_MODULE_FILES, SERVER_MODULE_FILES } from "../generated/modules";
import { FIRST_BOOT_SCRIPT } from "./first-boot";
import { SERVER_FIREWALL_FILE } from "./server-firewall";

/**
 * The files of one provider's server module: its own, and the files OpsCrew adds to every server
 * module (the first boot's `cloud-init.yaml.tftpl`, ADR 0029 D5). A provider whose servers take the
 * first boot as a startup script also gets `first-boot.sh.tftpl` (D12). A provider whose firewall
 * is the server's own (`firewallCheck` `server`, issue #13) gets `server-firewall.sh.tftpl`, the
 * first step of its first boot: of the startup script (Kamatera), or a boothook before the
 * cloud-config (UpCloud, #69). The others never do.
 */
export function serverModuleFiles(
  terraform: Pick<ProviderTerraform, "module" | "firstBoot">,
  firewallCheck?: ProviderSecOps["firewallCheck"],
): Record<string, string> {
  const script = terraform.firstBoot === "script";
  const shared = Object.entries(SERVER_MODULE_FILES).filter(([path]) =>
    path === FIRST_BOOT_SCRIPT
      ? script
      : path === SERVER_FIREWALL_FILE
        ? firewallCheck === "server"
        : true,
  );
  return { ...terraform.module.files, ...Object.fromEntries(shared) };
}

/**
 * Every module OpsCrew vendors beside a root module, by `<module>/<path>`: its own (Cloudflare's),
 * each edge provider's module from its definition (e.g. `bunny-edge`), and each cloud provider's
 * server module with the files OpsCrew adds to it (ADR 0029 D5 and D12), its load balancer's and
 * its volume's (D16). A provider whose servers are set up by host plans gets none of them: its
 * server has no first boot of OpsCrew's (D15).
 */
export const MODULE_FILES: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.entries(OWN_MODULE_FILES),
  ...EDGE_PROVIDERS.flatMap(({ terraform: { module } }) =>
    module === undefined
      ? []
      : Object.entries(module.files).map(
          ([path, content]) => [`${module.name}/${path}`, content] as const,
        ),
  ),
  ...CLOUD_PROVIDERS.flatMap(({ id, terraform, texts }) => [
    ...Object.entries(
      setsUpByHostPlan(id)
        ? terraform.module.files
        : serverModuleFiles(terraform, texts.secops.firewallCheck),
    ).map(([path, content]) => [`${terraform.module.name}/${path}`, content] as const),
    ...(terraform.loadBalancerModule === undefined
      ? []
      : Object.entries(terraform.loadBalancerModule.files).map(
          ([path, content]) => [`${terraform.loadBalancerModule?.name}/${path}`, content] as const,
        )),
    ...(terraform.loadBalancerModule?.network === undefined
      ? []
      : Object.entries(terraform.loadBalancerModule.network.files).map(
          ([path, content]) =>
            [`${terraform.loadBalancerModule?.network?.name}/${path}`, content] as const,
        )),
    ...(terraform.volumeModule === undefined
      ? []
      : Object.entries(terraform.volumeModule.files).map(
          ([path, content]) => [`${terraform.volumeModule?.name}/${path}`, content] as const,
        )),
  ]),
]);
