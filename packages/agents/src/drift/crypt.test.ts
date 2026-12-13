import {
  cryptMarkerText,
  cryptUnitSha256,
  headerScriptSha256,
  unlockScriptSha256,
} from "@opscrew/connector-ssh-host";
import { describe, expect, it } from "vitest";
import { evaluateCryptDrift, parseCryptDriftOutput } from "./crypt";

const APP = "shop";

function healthyMounted() {
  return {
    mounted: true,
    marker: cryptMarkerText(APP),
    mountAttr: "--------------e-------",
    unitSha: cryptUnitSha256(APP),
    unlockSha: unlockScriptSha256(),
    headerSha: headerScriptSha256(),
  };
}

describe("data-crypt drift (T8116)", () => {
  it("reports zero differences when mounted marker, unit and script hashes all match", () => {
    expect(evaluateCryptDrift(APP, healthyMounted())).toEqual([]);
  });

  it("reports zero differences when unmounted with immutable attribute and matching hashes", () => {
    expect(
      evaluateCryptDrift(APP, {
        ...healthyMounted(),
        mounted: false,
        marker: null,
        mountAttr: "----i---------e-------",
      }),
    ).toEqual([]);
  });

  it("reports missing or wrong .opscrew-crypt marker when mounted", () => {
    const missing = evaluateCryptDrift(APP, { ...healthyMounted(), marker: null });
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      area: "data-crypt",
      detail: expect.stringContaining(".opscrew-crypt"),
      restoredByProvision: true,
    });

    const wrong = evaluateCryptDrift(APP, { ...healthyMounted(), marker: "opscrew-crypt 1 other" });
    expect(wrong).toHaveLength(1);
    expect(wrong[0]?.detail).toContain("does not match");
  });

  it("reports missing immutable mount-point attribute when unmounted", () => {
    const diffs = evaluateCryptDrift(APP, {
      ...healthyMounted(),
      mounted: false,
      marker: null,
      mountAttr: "--------------e-------",
    });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.detail).toContain("immutable (i)");
  });

  it("reports mismatched or missing unit, unlock script, and header script hashes", () => {
    const diffs = evaluateCryptDrift(APP, {
      ...healthyMounted(),
      unitSha: "0".repeat(64),
      unlockSha: null,
      headerSha: "f".repeat(64),
    });
    expect(diffs).toHaveLength(3);
    expect(diffs.map((d) => d.detail).join("\n")).toContain("systemd unit");
    expect(diffs.map((d) => d.detail).join("\n")).toContain("unlock script");
    expect(diffs.map((d) => d.detail).join("\n")).toContain("header backup script");
  });

  it("parses raw shell output from cryptDriftCommand", () => {
    const parsed = parseCryptDriftOutput(
      [
        "mounted=no",
        "marker=",
        "mountAttr=----i---------e-------",
        `unitSha=${cryptUnitSha256(APP)}`,
        `unlockSha=${unlockScriptSha256()}`,
        `headerSha=${headerScriptSha256()}`,
      ].join("\n"),
    );
    expect(evaluateCryptDrift(APP, parsed)).toEqual([]);
  });
});
