/**
 * The phases below read cloud provider facts from the registry (`@opscrew/providers`, ADR 0029,
 * FR-2601): no code in them names Hetzner's or DigitalOcean's id, except the object-storage code,
 * where they are bucket providers, a choice of its own (026 plan 3). And no code, fake, fixture or
 * test keeps a list or a map of cloud provider ids: they read the definitions (ADR 0041 D10).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { idListsUnder } from "@opscrew/core/testing";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../", import.meta.url));

/** The folders that read cloud provider facts from the registry, not from tables. */
const FOLDERS = [
  "providers",
  "design",
  "interview",
  "init",
  "shared",
  "retarget",
  "provision",
  "destroy",
  "advise",
  "rotate",
  "snapshot",
  "secure",
  "environments",
  "drift",
  "verify",
  "status",
  "serverless",
  "runners",
  "monitoring",
  "logs",
  "localhost",
];

/** The object-storage code: `hetzner` and `digitalocean` are bucket providers there. */
const OBJECT_STORAGE = new Set([
  "design/storage.ts",
  "provision/storage.ts",
  "retarget/bucket.ts",
  "shared/rclone.ts",
  "snapshot/offsite.ts",
]);

/** True for code: not a test, a test's fakes or a fixture. */
function isCode(path: string): boolean {
  return (
    path.endsWith(".ts") &&
    !path.endsWith(".test.ts") &&
    !path.endsWith(".fakes.ts") &&
    !path.includes("__fixtures__/")
  );
}

/** Each line of code that quotes a cloud provider's id: `file: line`. */
function quotedIds(): string[] {
  return FOLDERS.flatMap((folder) =>
    readdirSync(join(SRC, folder), { recursive: true, encoding: "utf8" })
      .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
      .filter((file) => isCode(file) && !OBJECT_STORAGE.has(file))
      .sort()
      .flatMap((file) =>
        readFileSync(join(SRC, file), "utf8")
          .split("\n")
          .filter((line) => /"(hetzner|digitalocean)"/.test(line))
          .map((line) => `${file}: ${line.trim()}`),
      ),
  );
}

/** The built-in cloud server providers' ids, as the registry lists them. */
const IDS = new Set(CLOUD_PROVIDERS.map(({ id }) => id));

/** The object-storage fakes and tests, beside {@link OBJECT_STORAGE}'s code. */
const OBJECT_STORAGE_TESTS = new Set([
  "design/storage.test.ts",
  "destroy/storage.test.ts",
  "provision/storage.test.ts",
  "retarget/bucket.test.ts",
  "shared/rclone.test.ts",
  "shared/s3.test.ts",
  "snapshot/offsite.test.ts",
  "testing/storage.ts",
]);

describe("cloud provider ids", () => {
  it("are never kept in a list or a map: code, fakes, fixtures and tests read the registry", () => {
    const skip = (file: string) => OBJECT_STORAGE.has(file) || OBJECT_STORAGE_TESTS.has(file);
    expect(idListsUnder(SRC, IDS, skip)).toEqual([
      // Object storage: Hetzner and DigitalOcean as bucket providers, and where each bucket
      // provider's storage is offered.
      expect.stringMatching(/^design\/components\.test\.ts:\d+: for \(const provider of \[/),
      expect.stringMatching(/^interview\/components\.ts:\d+: const OFFERED_WHERE/),
      // The providers whose new server the fake engines script one by one (`scenario`, the
      // Droplet's plan), until their plans come from each module's resources.
      expect.stringMatching(/^provision\/first-boot\.test\.ts:\d+: describe\.each\(\[/),
      expect.stringMatching(/^provision\/provision\.test\.ts:\d+: it\.each\(\[/),
      // The old sides a move is tested from, one cloud with its own firewalls among them, and
      // the clouds whose first-boot repair the fake connectors script.
      expect.stringMatching(/^retarget\/beside\.test\.ts:\d+: const OLD_SIDES/),
      expect.stringMatching(/^retarget\/first-boot\.test\.ts:\d+: describe\.each\(\[/),
      // The `servers` output of two servers, as the parser reads it.
      expect.stringMatching(/^shared\/server-address\.test\.ts:\d+: servers: \{/),
    ]);
  });

  it("are never quoted outside the object-storage code", () => {
    expect(quotedIds()).toEqual([
      // A bucket at Hetzner, DigitalOcean (Spaces) or Contabo stays wherever the app runs.
      'design/components.ts: old.provider === "hetzner" ||',
      'design/components.ts: old.provider === "digitalocean" ||',
      // Only Hetzner signs with the bucket's region; Spaces and Contabo with us-east-1.
      'shared/s3.ts: region: bucket.provider === "hetzner" ? bucket.region : "us-east-1",',
    ]);
  });
});
