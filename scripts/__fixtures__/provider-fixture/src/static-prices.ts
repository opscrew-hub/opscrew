/**
 * FixtureCloud's dated static price list: one size in two locations. Made up for the fixture
 * (ADR 0041, D12); EUR, excluding VAT, billed by the started hour up to the monthly price.
 */
export const STATIC_PRICES_AS_OF = "2026-12-01T00:00:00.000Z";

/** The locations of the price list. */
export const STATIC_LOCATIONS: readonly string[] = ["fra1", "nyc1"];

/** Automated backups, as a percentage of the server price. */
export const BACKUP_PERCENT = 20;

/** A load balancer per month, by size. */
export const LOAD_BALANCER_MONTHLY: Readonly<Record<string, number>> = { "fx-lb": 6 };

/** A whole-server snapshot per GB per month. */
export const SNAPSHOT_PER_GB_MONTH = 0.012;

/** A whole-server snapshot per GB per hour, up to {@link SNAPSHOT_PER_GB_MONTH} in a month. */
export const SNAPSHOT_PER_GB_HOUR = 0.00002;

/** The one size, offered in every location of {@link STATIC_LOCATIONS}. */
export const STATIC_SIZE = {
  id: "fx-2c-4g",
  vcpus: 2,
  memoryGb: 4,
  diskGb: 80,
  monthly: 8,
  hourly: 0.0128,
} as const;
