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

/** Every revision up to `last`. */
const upTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

/** What Forgejo's and Gitea's workflows did before 0.2.18 with the instance's token. */
const JOB_TOKEN_SENT =
  "The workflow called other Git hosts (GitHub, Codeberg, Gitea.com) with the instance's own job token.";

/** What Bitbucket's pipeline did before 0.2.18 with the registry's login and the deploy's secrets. */
const LOGIN_IN_CLONE =
  "The build step kept the registry's login in the folder the image is built from, so an image whose Dockerfile copies that whole folder can hold it, and someone who may start a pipeline with variables of their own could read the deploy's secrets. After the repair, replace the registry's token and delete the older images.";

/** What Azure DevOps' pipeline allowed before 0.2.18. */
const FOREIGN_PIPELINE =
  "A pipeline someone else made with OpsCrew's name and folder could be taken for its own and get the app's secrets. Before the repair, look at the pipeline named OpsCrew in Azure DevOps: if it isn't OpsCrew's or has variables you don't know, delete it and replace the app's secrets.";

/** Known-affected template revisions bundled into this CLI. */
export const AFFECTED_REVISIONS: readonly AffectedRevision[] = [
  ...(
    [
      ["gha-deploy", 6],
      ["deploy-steps", 7],
      ["forgejo-gitea-deploy", 8],
    ] as const
  ).map(([template, last]) => ({
    id: "opscrew-077-values-before-start",
    template,
    revisions: upTo(last),
    fixedIn: "0.2.15",
    summary: VALUES_BEFORE_START,
  })),
  {
    id: "GHSA-f4v5-9w44-qp7r",
    template: "forgejo-gitea-deploy",
    revisions: upTo(14),
    fixedIn: "0.2.18",
    summary: JOB_TOKEN_SENT,
  },
  {
    id: "GHSA-8rv9-8j83-hc8w",
    template: "bitbucket-deploy",
    revisions: upTo(26),
    fixedIn: "0.2.18",
    summary: LOGIN_IN_CLONE,
  },
  {
    id: "GHSA-px5f-4pfx-mp6g",
    template: "azure-pipelines-deploy",
    revisions: upTo(27),
    fixedIn: "0.2.18",
    summary: FOREIGN_PIPELINE,
  },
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
