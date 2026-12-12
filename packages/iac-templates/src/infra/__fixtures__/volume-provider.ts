/**
 * Providers that declare an attached volume (ADR 0029, D16), for the tests that mock
 * `@opscrew/providers` while no built-in provider has one: Hetzner's definition with the volume
 * attached on the volume's side (its module takes the server's id), and DigitalOcean's with the
 * volume attached on the server's side (the server module takes `volume_ids`). Their volume modules
 * are stubs: one file, which the root vendors.
 *
 * ```ts
 * vi.mock("@opscrew/providers", async (importOriginal) => {
 *   const { withVolumeProviders } = await import("./__fixtures__/volume-provider");
 *   return withVolumeProviders(await importOriginal());
 * });
 * ```
 */
import type {
  CloudProviderDefinition,
  ModuleCall,
  ProviderVolumeCall,
} from "@opscrew/contracts";
import type * as Providers from "@opscrew/providers";

/** The stub volume module's only file. */
export const STUB_VOLUME_FILE = "main.tf";

/** `base` with a volume attached on the `side` given. */
function withVolume(
  base: CloudProviderDefinition,
  side: "server" | "volume",
): CloudProviderDefinition {
  const { terraform } = base;
  const moduleArguments = (call: ModuleCall) => [
    ...terraform.moduleArguments(call),
    ...(side === "server" && call.volumeIds !== undefined
      ? [["volume_ids", call.volumeIds] as const]
      : []),
  ];
  return {
    ...base,
    offering: {
      ...base.offering,
      volume: {
        perGbMonth: 0.05,
        pricesAsOf: "2026-12-10T00:00:00.000Z",
        pricingSource: "https://example.com/volume-pricing",
        billing: "hourly",
      },
    },
    terraform: {
      ...terraform,
      moduleArguments,
      volumeModule: {
        name: `${base.id}-volume`,
        files: { [STUB_VOLUME_FILE]: `# A stub of ${base.displayName}'s volume module.\n` },
        arguments: (call: ProviderVolumeCall) => [
          // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
          ["name", `"\${var.app_name}-${call.server}-volume"`],
          ["location", `var.${call.prefix}location`],
          ["size_gb", `var.${call.prefix}volume_gb`],
          ...(side === "volume"
            ? [["server_id", `module.${call.serverModule}.server_id`] as const]
            : []),
          ...(terraform.deleteProtectionVariable
            ? [["delete_protection", `var.${call.prefix}delete_protection`] as const]
            : []),
          ["labels", '{ "managed-by" = "opscrew", app = var.app_name }'],
        ],
      },
    },
  };
}

/** `actual` with Hetzner's and DigitalOcean's definitions given a volume, as above. */
export function withVolumeProviders(actual: typeof Providers): typeof Providers {
  const stubs = new Map([
    ["hetzner", withVolume(actual.cloudProvider("hetzner"), "volume")],
    ["digitalocean", withVolume(actual.cloudProvider("digitalocean"), "server")],
  ]);
  const swap = (provider: CloudProviderDefinition) => stubs.get(provider.id) ?? provider;
  return {
    ...actual,
    CLOUD_PROVIDERS: actual.CLOUD_PROVIDERS.map(swap),
    CLOUD_TARGET_PROVIDERS: actual.CLOUD_TARGET_PROVIDERS.map(swap),
    cloudProvider: (id: string) => stubs.get(id) ?? actual.cloudProvider(id),
  };
}
