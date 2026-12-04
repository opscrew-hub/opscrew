import { describe, expect, it } from "vitest";
import { unifiedDiff } from "./line-diff";

describe("unifiedDiff", () => {
  it("returns empty string for identical content (ignoring CRLF)", () => {
    expect(unifiedDiff("a.yml", "one\ntwo\n", "one\r\ntwo\r\n")).toBe("");
    expect(unifiedDiff("a.yml", "", "")).toBe("");
  });

  it("formats a single-line replacement with headers and context", () => {
    const before = "line1\nline2\nold\nline4\nline5\n";
    const after = "line1\nline2\nnew\nline4\nline5\n";
    expect(unifiedDiff(".github/workflows/opscrew-deploy.yml", before, after)).toBe(
      [
        "--- a/.github/workflows/opscrew-deploy.yml",
        "+++ b/.github/workflows/opscrew-deploy.yml",
        "@@ -1,5 +1,5 @@",
        " line1",
        " line2",
        "-old",
        "+new",
        " line4",
        " line5",
      ].join("\n"),
    );
  });

  it("splits distant changes into separate hunks with 3 lines of context", () => {
    const lines = Array.from({ length: 15 }, (_, i) => `l${i + 1}`);
    const before = `${lines.join("\n")}\n`;
    const edited = [...lines];
    edited[0] = "L1";
    edited[14] = "L15";
    const patch = unifiedDiff("f.yml", before, `${edited.join("\n")}\n`);
    expect(patch.match(/^@@ /gm)).toHaveLength(2);
    expect(patch).toContain("@@ -1,4 +1,4 @@\n-l1\n+L1\n l2\n l3\n l4");
    expect(patch).toContain("@@ -12,4 +12,4 @@\n l12\n l13\n l14\n-l15\n+L15");
  });

  it("handles empty-to-non-empty and non-empty-to-empty diffs", () => {
    expect(unifiedDiff("f.yml", "", "alpha\nbeta\n")).toBe(
      ["--- a/f.yml", "+++ b/f.yml", "@@ -0,0 +1,2 @@", "+alpha", "+beta"].join("\n"),
    );
    expect(unifiedDiff("f.yml", "alpha\nbeta\n", "")).toBe(
      ["--- a/f.yml", "+++ b/f.yml", "@@ -1,2 +0,0 @@", "-alpha", "-beta"].join("\n"),
    );
  });
});
