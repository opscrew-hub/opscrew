/**
 * No code, fixture or test under `src` keeps a list or a map of cloud server provider ids: they
 * read the definitions from the registry (ADR 0041 D10). The object-storage code is apart, where
 * Hetzner and DigitalOcean are bucket providers, a choice of its own (026 plan 3).
 */
import { fileURLToPath } from "node:url";
import { idListsUnder } from "@opscrew/core/testing";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("./", import.meta.url));

/** The object-storage code and its tests: `hetzner` and `digitalocean` are bucket providers. */
const OBJECT_STORAGE = new Set([
  "infra/storage.ts",
  "infra/storage.test.ts",
  "offsite.ts",
  "offsite.test.ts",
  "prices.ts",
  "prices.test.ts",
]);

/** The built-in cloud server providers' ids, as the registry lists them. */
const IDS = new Set(CLOUD_PROVIDERS.map(({ id }) => id));

describe("cloud provider ids", () => {
  it("are never kept in a list or a map: code, fixtures and tests read the registry", () => {
    const skip = (file: string) => file.startsWith("generated/") || OBJECT_STORAGE.has(file);
    expect(idListsUnder(SRC, IDS, skip)).toEqual([
      // The extra servers' locations and sizes, other than each provider's `samples`, which the
      // servers' snapshots and the runbook's network table show.
      expect.stringMatching(/^infra\/__fixtures__\/servers\.ts:\d+: const EXTRA_TARGETS/),
      // These providers' Terraform providers call the live API at plan, so their replacement check
      // runs in the live list (076 Wave 5).
      expect.stringMatching(/^infra\/storage-replace\.test\.ts:\d+: const NEEDS_LIVE_API_AT_PLAN/),
    ]);
  });
});
