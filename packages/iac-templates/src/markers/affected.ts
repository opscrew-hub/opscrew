/**
 * Known-affected template revisions shipped with OpsCrew (feature 061, plan design 7).
 * Empty until a published advisory names affected template revisions and the OpsCrew release
 * that fixes them.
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

/** Known-affected template revisions bundled into this CLI. */
export const AFFECTED_REVISIONS: readonly AffectedRevision[] = [];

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
