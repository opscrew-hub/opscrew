import { describe, expect, it } from "vitest";
import {
  AFFECTED_REVISIONS,
  type AffectedRevision,
  affectedAdvisories,
  affectedRepairHint,
} from "./affected";

describe("AFFECTED_REVISIONS (FR-6106)", () => {
  it("starts empty until an advisory is published", () => {
    expect(AFFECTED_REVISIONS).toEqual([]);
    expect(affectedAdvisories("gha-deploy", 1)).toEqual([]);
  });

  it("matches exact template and revision entries and formats the repair hint", () => {
    const table: AffectedRevision[] = [
      {
        id: "GHSA-0000-0000-0001",
        template: "gha-deploy",
        revisions: [1, 2],
        fixedIn: "0.2.15",
        summary: "Example workflow issue.",
      },
      {
        id: "GHSA-0000-0000-0002",
        template: "gha-preview",
        revisions: [1],
        fixedIn: "0.2.16",
        summary: "Example preview issue.",
      },
    ];
    expect(affectedAdvisories("gha-deploy", 1, table).map((a) => a.id)).toEqual([
      "GHSA-0000-0000-0001",
    ]);
    expect(affectedAdvisories("gha-deploy", 3, table)).toEqual([]);
    expect(affectedAdvisories("gha-preview", 1, table).map((a) => a.id)).toEqual([
      "GHSA-0000-0000-0002",
    ]);
    expect(affectedRepairHint("0.2.15")).toBe(
      "run `npx opscrew provision` with OpsCrew 0.2.15 or later",
    );
  });
});
