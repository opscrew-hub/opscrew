/**
 * Monthly object storage prices, one formula per provider, for the use design expects
 * (`storage.objectStorage.expected`). A cloud provider's are in its definition, `objectStorage`
 * (feature 119); here are Cloudflare R2's and Garage's, which are no server provider's. Neither
 * publishes them through an API OpsCrew reads, so each names its source and the date it was checked
 * (research.md R3); refresh them at release time. Amounts exclude VAT and are not rounded.
 */
import type {
  ObjectStoragePrice,
  ObjectStorageProviderId,
  ObjectStorageUse,
  ProviderObjectStorageSpec,
} from "@opscrew/contracts";
import { CLOUD_PROVIDERS } from "@opscrew/providers";

/** The use a price is estimated for: GB stored all month and GB sent out a month. */
export type StorageUse = ObjectStorageUse;

/** A monthly estimate with where its figures come from. */
export type StoragePrice = ObjectStoragePrice;

/** Where the plan's bucket can be: at Cloudflare, at a cloud provider, or in Garage on the server. */
type StorageProvider = "r2" | ObjectStorageProviderId | "garage";

/**
 * The object storage of the cloud provider `id`, as its definition has it; undefined for a provider
 * that sells none and for any other id (`r2`, `garage`, `s3`, a server the user owns).
 */
export function providerStorage(id: string): ProviderObjectStorageSpec | undefined {
  return CLOUD_PROVIDERS.find((provider) => provider.id === id)?.objectStorage;
}

/** `of` each cloud provider's object storage, by the provider's id. */
export function byStorageProvider<T, Id extends string = ObjectStorageProviderId>(
  of: (storage: ProviderObjectStorageSpec) => T,
): Record<Id, T> {
  return Object.fromEntries(
    CLOUD_PROVIDERS.flatMap(({ id, objectStorage }) =>
      objectStorage === undefined ? [] : [[id, of(objectStorage)]],
    ),
  ) as Record<Id, T>;
}

/** The part of `used` beyond the `included` amount. */
const over = (used: number, included: number) => Math.max(0, used - included);

/** Each object storage provider's monthly price, keyed like `storage.objectStorage.provider`. */
export const STORAGE_PRICES: Readonly<
  Record<StorageProvider, { monthlyPrice(use: StorageUse): StoragePrice }>
> = {
  /**
   * Cloudflare R2 Standard: USD 0.0185 per GB-month after 10 GB-months, Class A operations
   * USD 4.50 and Class B USD 0.36 per million after 1 and 10 million free, no egress charge.
   * Cloudflare bills each started GB-month and million. Operations are estimated from use,
   * conservatively with objects of about 1 MB: every stored object written once a month (1,000
   * Class A per GB stored) and one read per MB sent out (1,000 Class B per GB). Subscriptions
   * started before 2027-01-01 keep USD 0.015 until 2027-03-15; OpsCrew cannot see when the user's
   * started, so it quotes the rate every subscription pays from then on.
   */
  r2: {
    monthlyPrice({ storageGb, egressGbPerMonth }: StorageUse): StoragePrice {
      const storage = 0.0185 * Math.ceil(over(storageGb, 10));
      const classA = 4.5 * Math.ceil(over(storageGb * 1_000, 1e6) / 1e6);
      const classB = 0.36 * Math.ceil(over(egressGbPerMonth * 1_000, 1e7) / 1e6);
      return {
        amount: storage + classA + classB,
        currency: "USD",
        source: "https://developers.cloudflare.com/r2/pricing/",
        checkedOn: "2026-12-09",
      };
    },
  },
  ...byStorageProvider(({ monthlyPrice }) => ({ monthlyPrice })),
  /** Garage on the user's own server or Portainer: no charge beyond the server. */
  garage: {
    monthlyPrice(_use: StorageUse): StoragePrice {
      return {
        amount: 0,
        currency: "USD",
        note: "Garage keeps the objects on the server's own disk, so it costs nothing extra.",
        source: "https://garagehq.deuxfleurs.fr/documentation/quick-start/",
        checkedOn: "2026-10-19",
      };
    },
  },
};

/** What each object storage provider is called in a sentence, keyed like {@link STORAGE_PRICES}. */
export const STORAGE_NAMES: Readonly<Record<StorageProvider, string>> = {
  r2: "Cloudflare R2",
  ...byStorageProvider(({ name }) => name),
  garage: "Garage on your server",
};
