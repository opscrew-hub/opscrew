/**
 * Known-affected template revisions shipped with OpsCrew (feature 061, plan design 7): each
 * advisory's affected template revisions and the OpsCrew release that fixes them.
 */

/** One published advisory naming affected template revisions and the release that fixes them. */
export interface AffectedRevision {
  /** Advisory identifier (for example a GHSA or CVE id). */
  id: string;
  /** Template id from `TEMPLATE_REVISIONS` (or a managed-cloud provider's workflow template id). */
  template: string;
  /** Template revision integers affected by this advisory. */
  revisions: readonly number[];
  /** First OpsCrew release that fixes the issue (for example `"0.2.15"`). */
  fixedIn: string;
  /** One-sentence plain-English summary of the issue. */
  summary: string;
}

/** What the deploy templates before 077's fix of a failed step before the start did (T7718). */
const VALUES_BEFORE_START =
  "A deploy step that failed after it wrote the app's new values, before the new version started, left app.env and Grafana Alloy's masking file (mask.re) out of step with the values the running app uses.";

/** Known-affected template revisions bundled into this CLI. */
export const AFFECTED_REVISIONS: readonly AffectedRevision[] = [
  ...(
    [
      ["gha-deploy", 5],
      ["deploy-steps", 5],
      ["forgejo-gitea-deploy", 6],
    ] as const
  ).map(([template, last]) => ({
    id: "opscrew-077-values-before-start",
    template,
    revisions: Array.from({ length: last }, (_, i) => i + 1),
    fixedIn: "0.2.15",
    summary: VALUES_BEFORE_START,
  })),
];

/**
 * Advisories in `table` (default {@link AFFECTED_REVISIONS}) that cover `template` at `revision`.
 */
export function affectedAdvisories(
  template: string,
  revision: number,
  table: readonly AffectedRevision[] = AFFECTED_REVISIONS,
): AffectedRevision[] {
  return table.filter((entry) => entry.template === template && entry.revisions.includes(revision));
}

/** Plain-English repair instruction for an affected revision. */
export function affectedRepairHint(fixedIn: string): string {
  return `run \`npx opscrew provision\` with OpsCrew ${fixedIn} or later`;
}
