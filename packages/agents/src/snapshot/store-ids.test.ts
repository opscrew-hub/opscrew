import { describe, expect, it } from "vitest";
import { requireSnapshotId } from "./store";

describe("a whole-server snapshot's id", () => {
  it("takes each provider's shape: a number, Contabo's two parts, OVHcloud's UUID", () => {
    for (const id of ["9001", "202611001:snap1762862400", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]) {
      expect(() => requireSnapshotId(id, { server: true })).not.toThrow();
    }
  });

  it("takes Proxmox VE's <vmid>:opscrew-<name>, and refuses any other name or an unsafe one", () => {
    for (const id of ["100:opscrew-20261207-1200", "100:opscrew-shop-20261208T120000Z"]) {
      expect(() => requireSnapshotId(id, { server: true })).not.toThrow();
      expect(() => requireSnapshotId(id)).toThrow(/only letters and digits/);
    }
    for (const id of [
      "100:opscrew-",
      "100:opscrew-../x",
      "100:opscrew-a/b",
      "100:opscrew-a;b",
      "100:opscrew-a b",
      "100:other-20261207-1200",
      "0:opscrew-20261207-1200",
      "x100:opscrew-20261207-1200",
      `100:opscrew-${"a".repeat(33)}`,
    ]) {
      expect(() => requireSnapshotId(id, { server: true })).toThrow(/is no snapshot's id/);
    }
  });

  it("keeps slash-qualified provider IDs out of data snapshots", () => {
    for (const id of ["private/42", "fr-par-1/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]) {
      expect(() => requireSnapshotId(id)).toThrow(/only letters and digits/);
    }
  });

  it("refuses a UUID as a data snapshot's id, and anything else that isn't one of those shapes", () => {
    expect(() => requireSnapshotId("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")).toThrow(
      /only letters and digits./,
    );
    for (const id of [
      "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/x",
      "private/not-a-number",
      "private/42/extra",
      "private/0",
      "private/../42",
      "fr-par-1/not-a-uuid",
      "fr-par-1/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/extra",
      "elsewhere/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "../etc",
      "a;b",
      "",
    ]) {
      expect(() => requireSnapshotId(id, { server: true })).toThrow(/is no snapshot's id/);
    }
  });
});
