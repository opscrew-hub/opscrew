/**
 * The phases below read cloud provider facts from the registry (`@opscrew/providers`, ADR 0029,
 * FR-2601): no code in them names a provider's id, also not for the buckets it sells (feature 119).
 * And no code, fake, fixture or test keeps a list or a map of cloud provider ids: they read the
 * definitions (ADR 0041 D10).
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

/** True for code: not a test, a test's fakes or a fixture. */
function isCode(path: string): boolean {
  return (
    path.endsWith(".ts") &&
    !path.endsWith(".test.ts") &&
    !path.endsWith(".fakes.ts") &&
    !path.includes("__fixtures__/")
  );
}

/** The built-in cloud server providers' ids, as the registry lists them. */
const IDS = new Set(CLOUD_PROVIDERS.map(({ id }) => id));

/** Each line of code that quotes a cloud provider's id: `file: line`. */
function quotedIds(): string[] {
  const quoted = new RegExp(`"(?:${[...IDS].join("|")})"`);
  return FOLDERS.flatMap((folder) =>
    readdirSync(join(SRC, folder), { recursive: true, encoding: "utf8" })
      .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
      .filter(isCode)
      .sort()
      .flatMap((file) =>
        readFileSync(join(SRC, file), "utf8")
          .split("\n")
          .filter((line) => quoted.test(line))
          .map((line) => `${file}: ${line.trim()}`),
      ),
  );
}

describe("cloud provider ids", () => {
  it("are never kept in a list or a map: code, fakes, fixtures and tests read the registry", () => {
    expect(idListsUnder(SRC, IDS, () => false)).toEqual([
      // Object storage: Hetzner and DigitalOcean as bucket providers.
      expect.stringMatching(/^design\/components\.test\.ts:\d+: for \(const provider of \[/),
      // The providers whose new server the fake engines script one by one (`scenario`, the
      // Droplet's plan), until their plans come from each module's resources.
      expect.stringMatching(/^provision\/first-boot\.test\.ts:\d+: describe\.each\(\[/),
      expect.stringMatching(/^provision\/provision\.test\.ts:\d+: it\.each\(\[/),
      // The two providers whose keys that test stores, one after the other.
      expect.stringMatching(/^provision\/storage\.test\.ts:\d+: expect\(lines\.map/),
      // The old sides a move is tested from, one cloud with its own firewalls among them, and
      // the clouds whose first-boot repair the fake connectors script.
      expect.stringMatching(/^retarget\/beside\.test\.ts:\d+: const OLD_SIDES/),
      expect.stringMatching(/^retarget\/first-boot\.test\.ts:\d+: describe\.each\(\[/),
      // The `servers` output of two servers, as the parser reads it.
      expect.stringMatching(/^shared\/server-address\.test\.ts:\d+: servers: \{/),
      // The bucket's region at each provider that the storage tests use.
      expect.stringMatching(/^testing\/storage\.ts:\d+: const BUCKET_REGIONS/),
    ]);
  });

  it("are never quoted", () => {
    expect(quotedIds()).toEqual([]);
  });
});
