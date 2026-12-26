import { type CloudProviderDefinition, OBJECT_STORAGE_PROVIDERS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { CLOUD_PROVIDERS, cloudProvider } from "./index";

type Storage = NonNullable<CloudProviderDefinition["objectStorage"]>;

/** The object storage of the provider `id`, which must have one. */
function storageOf(id: string): Storage {
  const storage = cloudProvider(id)?.objectStorage;
  if (storage === undefined) throw new Error(`${id} has no object storage`);
  return storage;
}

/** The key's facts of a storage whose key is made as `made`. */
function keyOf<Made extends Storage["key"]["made"]>(id: string, made: Made) {
  const { key } = storageOf(id);
  if (key.made !== made) throw new Error(`${id}'s key is ${key.made}`);
  return key as Extract<Storage["key"], { made: Made }>;
}

/** Prices for a small use, one at the edge of what the base price includes, and a large one. */
const USES = [
  { storageGb: 10, egressGbPerMonth: 5 },
  { storageGb: 268, egressGbPerMonth: 1_099 },
  { storageGb: 5_000, egressGbPerMonth: 20_000 },
];

describe("object storage in the providers' definitions (feature 119)", () => {
  it("is what the generated list names", () => {
    expect(
      Object.values(CLOUD_PROVIDERS)
        .filter((provider) => provider.objectStorage !== undefined)
        .map(({ id }) => id),
    ).toEqual([...OBJECT_STORAGE_PROVIDERS]);
  });

  it("costs the same at each provider as before it was theirs, to the cent", () => {
    const cents = (id: string) =>
      USES.map((use) => storageOf(id).monthlyPrice(use).amount.toFixed(2));
    expect(cents("hetzner")).toEqual(["6.49", "6.49", "50.41"]);
    expect(cents("digitalocean")).toEqual(["5.00", "5.00", "269.14"]);
    expect(cents("contabo")).toEqual(["2.49", "2.49", "2.49"]);
  });

  it("names the source of each price, its day and what to know about it", () => {
    const facts = (id: string) => {
      const { amount: _amount, ...rest } = storageOf(id).monthlyPrice(USES[0] as (typeof USES)[0]);
      return rest;
    };
    expect(facts("hetzner")).toEqual({
      currency: "EUR",
      note: "Hetzner charges the base price once per account, for every hour any bucket exists. If your account already pays it, this app adds only what it uses beyond the shared quota.",
      source: "https://www.hetzner.com/storage/object-storage/",
      checkedOn: "2026-10-19",
    });
    expect(facts("digitalocean")).toEqual({
      currency: "USD",
      note: "DigitalOcean charges the base price once per account, for all its Spaces buckets. If your account already pays it, this app adds only what it uses beyond the shared quota.",
      source: "https://docs.digitalocean.com/products/spaces/details/pricing/",
      checkedOn: "2026-10-19",
    });
    expect(facts("contabo")).toEqual({
      currency: "EUR",
      note: "This is Contabo's price from its smallest size, with free transfer. What a larger storage costs is Contabo's price, not checked by OpsCrew. One storage per region serves all your buckets there: if your account already has one, this app adds nothing.",
      source: "https://contabo.com/en/object-storage/",
      checkedOn: "2026-11-13",
    });
  });

  it("has its region at each server location that has one", () => {
    const at = (id: string, locations: string[]) => locations.map(storageOf(id).regionAt);
    expect(at("hetzner", ["fsn1", "nbg1", "hel1", "ash", "hil", "sin"])).toEqual([
      "fsn1",
      "nbg1",
      "hel1",
      undefined,
      undefined,
      undefined,
    ]);
    expect(at("digitalocean", ["fra1", "nyc1", "nyc3"])).toEqual(["fra1", "nyc3", "nyc3"]);
    expect(at("contabo", ["EU", "US-east", "US-west", "SIN", "UK"])).toEqual([
      "EU",
      "US-central",
      "US-central",
      "SIN",
      undefined,
    ]);
    expect(storageOf("hetzner").regions).toEqual(["fsn1", "nbg1", "hel1"]);
    expect(storageOf("digitalocean").regions).toBeUndefined();
    expect(storageOf("contabo").regions).toBeUndefined();
  });

  it("has the words and addresses of today's infrastructure code", () => {
    const words = (id: string) => {
      const { name, regionDescription, endpoint, signing, rclone } = storageOf(id);
      return {
        name,
        region: regionDescription("the app's bucket"),
        endpoint: endpoint?.("eu"),
        signing,
        rclone,
      };
    };
    expect(words("hetzner")).toEqual({
      name: "Hetzner Object Storage",
      region: "Hetzner Object Storage location of the app's bucket, for example fsn1.",
      endpoint: "https://eu.your-objectstorage.com",
      signing: undefined,
      rclone: { provider: "Hetzner", moveProvider: "Other" },
    });
    expect(words("digitalocean")).toEqual({
      name: "DigitalOcean Spaces",
      region: "Spaces region of the app's bucket, for example fra1.",
      endpoint: "https://eu.digitaloceanspaces.com",
      signing: {
        region: "us-east-1",
        note: "Spaces creates buckets only with us-east-1 here; the endpoint picks the real region.",
      },
      rclone: { provider: "DigitalOcean" },
    });
    expect(words("contabo")).toEqual({
      name: "Contabo Object Storage",
      region:
        "Contabo Object Storage's S3 endpoint of the app's bucket (its s3Url, for example https://eu2.contabostorage.com), which OpsCrew reads from Contabo's API and sets as TF_VAR_endpoint when it runs the engine.",
      endpoint: undefined,
      signing: {
        region: "us-east-1",
        note: "The endpoint picks Contabo's storage; requests are signed for us-east-1 (unverified live).",
      },
      rclone: { provider: "Other" },
    });
  });

  it("says letter by letter how the user makes and revokes a key", () => {
    const hetzner = keyOf("hetzner", "console");
    expect(hetzner.steps("shop")).toEqual([
      "Open the Hetzner Cloud Console (https://console.hetzner.cloud), choose the project the server is in, and go to Security → S3 credentials.",
      "Choose Generate credentials, with the description opscrew-shop. A Hetzner key works for every bucket of its project; a key of this app's own can be revoked without touching other apps.",
      "Copy the access key and the secret key: Hetzner shows the secret key only once.",
    ]);
    expect(hetzner.place).toBe(
      "Hetzner Cloud Console → Security → S3 credentials (https://console.hetzner.cloud)",
    );
    const digitalocean = keyOf("digitalocean", "console");
    expect(digitalocean.steps("shop")).toEqual([
      "Open Spaces Object Storage → Access Keys in the DigitalOcean control panel (https://cloud.digitalocean.com/spaces/access_keys) and choose Create Access Key.",
      "Choose Full Access (a key limited to buckets cannot create the bucket) and name it opscrew-shop.",
      "Copy the access key ID and the secret key: DigitalOcean shows the secret key only once.",
    ]);
    expect(digitalocean.place).toBe(
      "DigitalOcean control panel → Spaces Object Storage → Access Keys (https://cloud.digitalocean.com/spaces/access_keys)",
    );
    expect(keyOf("contabo", "ordered")).toEqual({
      made: "ordered",
      sizeGb: 250,
      transfer: "free transfer",
      panel: "Contabo's Customer Control Panel",
    });
  });

  it("says where it is offered, which region to choose and what a move's copy costs", () => {
    expect(OBJECT_STORAGE_PROVIDERS.map((id) => storageOf(id).offeredWhere)).toEqual([
      "on Hetzner Cloud in Falkenstein, Nuremberg or Helsinki",
      "on DigitalOcean",
      "on Contabo",
    ]);
    expect(OBJECT_STORAGE_PROVIDERS.map((id) => storageOf(id).backups)).toEqual([
      { expires: true, regionHelp: "Choose one of fsn1, nbg1, hel1" },
      { expires: false, regionHelp: "Choose a Spaces region, such as fra1, ams3 or nyc3" },
      undefined,
    ]);
    expect(OBJECT_STORAGE_PROVIDERS.map((id) => storageOf(id).egressText?.("12 GB", 12))).toEqual([
      "Egress: the copy sends about 12 GB out of Hetzner Object Storage, which includes about 1 TB of traffic a month in its base price; what Hetzner charges beyond that is not known to OpsCrew.",
      "Egress: the copy sends about 12 GB out of DigitalOcean Spaces, which includes 1,024 GiB of outbound traffic a month and then charges $0.01 per GiB: at most $0.12 for this copy.",
      undefined,
    ]);
  });
});
