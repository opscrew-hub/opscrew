import { describe, expect, it } from "vitest";
import {
  AFFECTED_REVISIONS,
  type AffectedRevision,
  affectedAdvisories,
  affectedRepairHint,
} from "./affected";
import { TEMPLATE_REVISIONS } from "./index";

describe("AFFECTED_REVISIONS (FR-6106)", () => {
  it("lists the deploy templates before the fix of a step that fails before the start (T7718)", () => {
    const before = { "gha-deploy": 6, "deploy-steps": 7, "forgejo-gitea-deploy": 8 } as const;
    for (const [template, last] of Object.entries(before)) {
      for (let revision = 1; revision <= last; revision++) {
        expect(affectedAdvisories(template, revision).map((a) => a.fixedIn)).toContain("0.2.15");
      }
      expect(affectedAdvisories(template, last + 1).map((a) => a.fixedIn)).not.toContain("0.2.15");
    }
    expect(
      AFFECTED_REVISIONS.filter((a) => a.fixedIn === "0.2.15")
        .map((a) => a.template)
        .sort(),
    ).toEqual(Object.keys(before).sort());
    expect(affectedAdvisories("gitlab-deploy", 1)).toEqual([]);
  });

  it("lists the pipelines 0.2.18 fixes, up to their last affected revision", () => {
    const fixed = AFFECTED_REVISIONS.filter((a) => a.fixedIn === "0.2.18");
    expect(fixed.map(({ id, template, revisions }) => [id, template, revisions.at(-1)])).toEqual([
      ["GHSA-f4v5-9w44-qp7r", "forgejo-gitea-deploy", 14],
      ["GHSA-8rv9-8j83-hc8w", "bitbucket-deploy", 26],
      ["GHSA-px5f-4pfx-mp6g", "azure-pipelines-deploy", 27],
    ]);
    for (const { id, template, revisions } of fixed) {
      const last = revisions.at(-1) ?? 0;
      const at = (revision: number) => affectedAdvisories(template, revision).map((a) => a.id);
      for (const revision of [1, 9, last]) expect(at(revision), template).toContain(id);
      expect(at(last + 1), template).not.toContain(id);
      // What this OpsCrew writes is not among them.
      expect(TEMPLATE_REVISIONS[template as keyof typeof TEMPLATE_REVISIONS]).toBeGreaterThan(last);
    }
  });

  it("lists every pipeline whose Railpack build had no secret build value, up to 0.2.18's", () => {
    const fixed = AFFECTED_REVISIONS.filter((a) => a.fixedIn === "0.2.19");
    expect(fixed.map(({ template, revisions }) => [template, revisions.at(-1)])).toEqual([
      ["gha-deploy", 28],
      ["gha-preview", 3],
      ["gha-portainer", 7],
      ["gha-own-swarm", 1],
      ["gha-kubernetes", 1],
      ["forgejo-gitea-deploy", 34],
    ]);
    for (const { id, template, revisions, summary } of fixed) {
      expect(id).toBe("opscrew-127-railpack-build-secret");
      const last = revisions.at(-1) ?? 0;
      const at = (revision: number) => affectedAdvisories(template, revision).map((a) => a.id);
      for (const revision of [1, last]) expect(at(revision), template).toContain(id);
      expect(at(last + 1), template).not.toContain(id);
      expect(TEMPLATE_REVISIONS[template as keyof typeof TEMPLATE_REVISIONS]).toBeGreaterThan(last);
      // Only an app Railpack builds, and the variables by what the plan calls them.
      for (const word of ["Railpack", "secret: true", "buildSecret: true", "NPM_TOKEN", "0.2.18"]) {
        expect(summary).toContain(word);
      }
    }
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
