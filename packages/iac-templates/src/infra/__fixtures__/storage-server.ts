import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  type StorageServer,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { type TestPlanOptions, testPlan } from "../../__fixtures__/plans";
import { testWireGuardKey } from "./servers";

/** The storage server's name in {@link storagePlan}. */
export const STORAGE_SERVER = "files";

/** The storage hostname of {@link storagePlan}. */
export const STORAGE_HOSTNAME = "storage.shop.example.com";

export interface StoragePlanOptions {
  /** The storage server's provider, `own` for a server the user owns (default hetzner). */
  provider?: CloudProvider | "own";
  /** The app's plan, as {@link testPlan} takes it (default: on Hetzner, `shop.example.com`). */
  app?: TestPlanOptions;
  /** `dns`, over the app's plan's own (another DNS provider, the zone's apex as the hostname). */
  dns?: Partial<DeployPlan["dns"]>;
  /** The storage hostname (default {@link STORAGE_HOSTNAME}). */
  hostname?: string;
}

/**
 * {@link testPlan} with the storage server `files` of kind `sftp-links` on a private network with
 * the app's server (`10.200.4.0/24`): 50 GB on a server OpsCrew creates at the provider's sample
 * location and size with its default image, or `/mnt/files` on a server the user owns. The plan is
 * parsed with the server the user's own; a created one is put in its place afterwards, since
 * plan-schema refuses a created storage server at a provider that declares no volume, and none
 * does yet (the tests stub one, `volume-provider.ts`).
 */
export function storagePlan(o: StoragePlanOptions = {}): DeployPlan {
  const provider = o.provider ?? "hetzner";
  const base = testPlan(o.app ?? { domain: "shop.example.com" });
  const hostname = o.hostname ?? STORAGE_HOSTNAME;
  const plan = DeployPlanSchema.parse({
    ...base,
    dns: { ...base.dns, ...o.dns },
    servers: [
      {
        name: STORAGE_SERVER,
        target: { provider: "own", mode: "vps-compose", arch: "amd64" },
        storage: { kind: "sftp-links", hostname, dir: "/mnt/files" },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [APP_SERVER, STORAGE_SERVER].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: testWireGuardKey(i + 1),
      })),
      devices: [],
    },
  });
  if (provider === "own") return plan;
  const { samples, offering } = cloudProvider(provider);
  const target = {
    provider,
    mode: "vps-compose" as const,
    location: samples.location,
    serverType: samples.serverType,
    image: offering.defaultImage,
    backups: false,
  };
  const storage: StorageServer = { kind: "sftp-links", hostname, volumeGb: 50 };
  return {
    ...plan,
    servers: plan.servers?.map((server) => ({ ...server, target, storage })),
  };
}
