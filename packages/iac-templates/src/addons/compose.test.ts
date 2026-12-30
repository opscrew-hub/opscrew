import { describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { addonImage } from "./compose";
import { EARLIER_ADDON_PINS } from "./earlier-pins";

const digest = (c: string) => `sha256:${c.repeat(64)}`;

describe("addonImage", () => {
  it("runs the pinned version by its digest", () => {
    const ref = `grafana/loki:3.7.11@${digest("a")}`;
    expect(addonImage(ref, "3.7.11")).toEqual({ image: ref, pinned: true });
  });

  it("keeps the digest of a version an earlier OpsCrew installed", () => {
    for (const earlier of EARLIER_ADDON_PINS) {
      const name = earlier.slice(0, earlier.indexOf("@"));
      const at = name.lastIndexOf(":");
      const current = Object.values(IMAGES).find(({ ref }) =>
        ref.startsWith(`${name.slice(0, at)}:`),
      );
      expect(current, name).toBeDefined();
      expect(current?.ref.startsWith(`${name}@`), `${name} is still the pin`).toBe(false);
      expect(addonImage(current?.ref ?? "", name.slice(at + 1))).toEqual({
        image: earlier,
        pinned: true,
      });
    }
  });

  it("runs a version OpsCrew never pinned by its tag", () => {
    expect(addonImage(`grafana/loki:3.7.11@${digest("a")}`, "3.6.0")).toEqual({
      image: "grafana/loki:3.6.0",
      pinned: false,
    });
  });
});
