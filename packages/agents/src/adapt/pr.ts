import { type Finding, SEVERITIES, type Severity } from "@opscrew/contracts";
import { upperFirst } from "@opscrew/core";
import type { CodeChangeKind, DeployPlan, ImageBuilder } from "@opscrew/plan-schema";
import { BUILDER_NAMES } from "../design/builder";
import type { CodeChange } from "../design/code-changes";
import { reviewListLines, type SecretFinding, secretItems } from "../provision/checklist";
import { BASELINE_MET, NO_DOCKERFILE_NEEDED } from "./build-files";

/** Title of the pull request opened by `opscrew adapt`. */
export const PULL_REQUEST_TITLE = "OpsCrew: prepare the app for deployment";

/** Last line of every pull request body OpsCrew writes. */
export const PULL_REQUEST_FOOTER = "Opened by OpsCrew";

const KIND_LABELS: Record<CodeChangeKind, string> = {
  dockerfile: "Production Dockerfile",
  dockerignore: ".dockerignore",
  "health-endpoint": "Health endpoint",
  "port-config": "Port read from the environment",
  "env-example": ".env.example",
  "build-config": "Build configuration",
  "trusted-proxy": "Trusted reverse-proxy configuration",
  "secret-removal": "Hard-coded secret moved to the environment",
  other: "Other change",
};

export interface PullRequestBodyInput {
  /** The plan's code changes with their final statuses. */
  changes: readonly CodeChange[];
  /** Notes per change id (from the Code-change agent or OpsCrew). */
  notes: Readonly<Record<string, string>>;
  /** Finding counts from the last `opscrew scan`, when one exists. */
  scanCounts?: Partial<Record<Severity, number>>;
  /** Repo-relative report and artefact files included in the branch. */
  reports: readonly string[];
  /** GitHub repository and branch, used to link the reports. */
  repo: { owner: string; repo: string };
  branch: string;
  /**
   * App name, container port and health path from the plan, for the review checklist; an app
   * without a web process has only its name.
   */
  app: { name: string; port?: number; healthPath?: string };
  /** How the user's Kubernetes cluster replaces the app's pods; absent on every other target. */
  cluster?: ClusterRollout | undefined;
  /** Packages the Code-change agent added. */
  addedDependencies: readonly string[];
  /** Ids of the changes OpsCrew made itself (templates and deterministic edits). */
  byOpsCrew: readonly string[];
  /**
   * The file a change was really made in, by change id, when it differs from the plan's path
   * (for example `route.js` where the plan says `route.ts`).
   */
  paths: Readonly<Record<string, string>>;
  /** The background-jobs note (FR-812) when the app also runs jobs that are not deployed yet. */
  backgroundJobs?: string;
  /** What detection noted about the app, such as parts OpsCrew does not deploy yet. */
  appNotes?: readonly string[];
  /** The database-migrations note (FR-813): the release command every deploy runs. */
  migrations?: string;
  /** What adapt did for the image's build: its section and the checklist's build line. */
  build?: PullRequestBuild;
  /** A server-less target's site, which the checklist builds instead of an image. */
  site?: PullRequestSite;
  /**
   * OpsCrew's secret rules' findings in the files the pull request changes; absent when the run
   * did not check them, which leaves the item to the reviewer.
   */
  secrets?: readonly SecretFinding[];
}

/** The site a server-less target builds and publishes, from the plan's target. */
export interface PullRequestSite {
  /** The target in a sentence: "Cloudflare hosting", "GitHub Pages". */
  target: string;
  /** `target.site.command`, run in `buildContext`; absent for a site with no build. */
  command?: string;
  buildContext: string;
  /** `target.site.outputDir`. */
  outputDir: string;
}

/** The image build in the pull request (absent: `docker build` at the root in the checklist). */
export interface PullRequestBuild {
  /** `app.build.builder`. */
  builder: ImageBuilder;
  /** `app.dockerfile` and `app.buildContext`, for the `docker build` line. */
  dockerfile: string;
  context: string;
  /** The runtime version file adapt added, with the version in it. */
  versionFile?: { path: string; version: string };
  /** The user's own Dockerfile's baseline findings, each with its fix (empty: it meets it). */
  baseline?: readonly Pick<Finding, "line" | "title" | "remediation">[];
}

/** The name of a builder that needs no Dockerfile (Buildpacks, Railpack); else undefined. */
function codeBuilder(builder: ImageBuilder | undefined): string | undefined {
  return builder === "buildpacks" || builder === "railpack" ? BUILDER_NAMES[builder] : undefined;
}

/** The `## Image build` section: who builds the image and the files adapt added or checked. */
function buildSection(build: PullRequestBuild): string[] {
  const named = codeBuilder(build.builder);
  const lines = [
    "",
    "## Image build",
    "",
    named !== undefined
      ? `${named} ${NO_DOCKERFILE_NEEDED}.`
      : `The deploy workflow builds the image with ${BUILDER_NAMES[build.builder]}, \`${build.dockerfile}\`.`,
  ];
  if (build.versionFile !== undefined) {
    lines.push(
      `- \`${build.versionFile.path}\` (added by OpsCrew): the runtime version the image uses, ${build.versionFile.version}, as recorded in \`opscrew/plan.yaml\` (\`app.build.runtime\`).`,
    );
  }
  if (build.baseline !== undefined) {
    lines.push(
      build.baseline.length === 0
        ? `- \`${build.dockerfile}\` ${BASELINE_MET}.`
        : `- \`${build.dockerfile}\` (yours, unchanged) misses OpsCrew's image baseline:`,
      ...build.baseline.map(
        (finding) => `  - line ${finding.line}: ${finding.title}. Fix: ${finding.remediation}`,
      ),
    );
  }
  return lines;
}

/** The reviewer's items that check the image: the build, and the container answering. */
function buildChecks(input: PullRequestBodyInput): string[] {
  const { name, port, healthPath } = input.app;
  const { build, site } = input;
  if (site !== undefined) {
    if (site.command === undefined) return [];
    const where = site.buildContext === "." ? "" : ` in \`${site.buildContext}\``;
    return [
      `The site builds: \`${site.command}\`${where} writes \`${site.outputDir}\`, which ${site.target} publishes.`,
    ];
  }
  const web = port === undefined || healthPath === undefined ? undefined : { port, healthPath };
  const named = codeBuilder(build?.builder);
  if (named !== undefined) {
    return [
      `The image is built with ${named} in the deploy workflow: after the merge, its build job succeeds and the deploy's health check${web === undefined ? "" : ` of \`${web.healthPath}\``} passes.`,
    ];
  }
  const custom =
    build !== undefined && (build.dockerfile !== "Dockerfile" || build.context !== ".");
  const command = custom
    ? `docker build -f ${build.dockerfile} -t ${name} ${build.context}`
    : `docker build -t ${name} .`;
  return [
    `The image builds: \`${command}\``,
    web === undefined
      ? `The container starts and keeps running: \`docker run --rm --env-file .env ${name}\``
      : `The container starts and \`http://localhost:${web.port}${web.healthPath}\` answers 200: \`docker run --rm -p ${web.port}:${web.port} --env-file .env ${name}\``,
  ];
}

/** How a cluster replaces the app's pods: one by one, or by stopping the old one first. */
export type ClusterRollout = "rolling" | "recreate";

/** {@link ClusterRollout} of `plan`'s app; undefined on every target but a cluster. */
export function clusterRollout(
  plan: Pick<DeployPlan, "target" | "app" | "deploy">,
): ClusterRollout | undefined {
  if (plan.target.provider !== "kubernetes") return undefined;
  return plan.app.single === true ? "recreate" : plan.deploy.strategy;
}

/** What a missing health endpoint means for deploys, in one plain sentence. */
export function healthCheckWarning(healthPath: string, cluster?: ClusterRollout): string {
  const start = `Until GET ${healthPath} answers 200, every deploy fails its health check`;
  switch (cluster) {
    case "rolling":
      return `${start}: its new pods get no visitors, and the last healthy release keeps running.`;
    case "recreate":
      return `${start}, and the app is down: its old pod stops before the new one starts.`;
    case undefined:
      return `${start} and is rolled back.`;
  }
}

function link(path: string, input: PullRequestBodyInput): string {
  const url = `https://github.com/${input.repo.owner}/${input.repo.repo}/blob/${encodeURI(input.branch)}/${encodeURI(path)}`;
  return `[\`${path}\`](${url})`;
}

function changeLine(
  change: CodeChange,
  notes: string | undefined,
  byOpsCrew: boolean,
  path = change.path,
): string[] {
  const box = change.status === "applied" ? "[x]" : "[ ]";
  const status =
    change.status === "pending"
      ? "to do"
      : change.status === "applied" && byOpsCrew
        ? "applied by OpsCrew"
        : change.status;
  const lines = [
    `- ${box} **${KIND_LABELS[change.kind]}** in \`${path}\` (${status}): ${change.reason}`,
  ];
  const text = notes?.trim().replace(/\s+/g, " ");
  if (text) lines.push(`  - Notes: ${text}`);
  return lines;
}

/**
 * Pull request body for `opscrew adapt`: every code change with its status and notes, links to
 * the committed reports, the scan summary counts, a review checklist and the closing line
 * "Opened by OpsCrew". Pure: callers redact the result before sending it.
 */
export function renderPullRequestBody(input: PullRequestBodyInput): string {
  const purpose =
    input.site === undefined ? "to run in a production container" : `for ${input.site.target}`;
  const lines: string[] = [
    `This pull request prepares the app ${purpose}. OpsCrew wrote the deterministic files and edits (marked "applied by OpsCrew"); the Code-change agent (when a model was configured) made the other code edits. Nothing is deployed until you merge and approve the infrastructure plan.`,
    "",
    "## Changes",
    "",
  ];
  if (input.changes.length === 0) lines.push("No code changes were needed.");
  const byOpsCrew = new Set(input.byOpsCrew);
  for (const change of input.changes) {
    lines.push(
      ...changeLine(
        change,
        input.notes[change.id],
        byOpsCrew.has(change.id),
        input.paths[change.id],
      ),
    );
  }
  const health = input.app.healthPath;
  if (
    health !== undefined &&
    input.changes.some((c) => c.kind === "health-endpoint" && c.status === "pending")
  ) {
    lines.push("", `**${healthCheckWarning(health, input.cluster)}**`);
  }
  if (input.addedDependencies.length > 0) {
    lines.push("", "New dependencies added by the Code-change agent:");
    for (const dependency of input.addedDependencies) lines.push(`- \`${dependency}\``);
  }

  if (input.backgroundJobs !== undefined) {
    lines.push("", "## Background jobs", "", input.backgroundJobs);
  }
  if (input.migrations !== undefined) {
    lines.push("", "## Database migrations", "", input.migrations);
  }
  if ((input.appNotes ?? []).length > 0) {
    lines.push("", "## Notes", "");
    for (const note of input.appNotes ?? []) lines.push(`- ${note}`);
  }
  if (input.build !== undefined) lines.push(...buildSection(input.build));

  lines.push("", "## Reports", "");
  if (input.reports.length === 0) lines.push("No OpsCrew reports were included.");
  for (const report of input.reports) lines.push(`- ${link(report, input)}`);

  lines.push("", "## Security scan", "");
  if (input.scanCounts === undefined) {
    lines.push(
      "No scan report was found. Run `opscrew scan` to check the app for security issues.",
    );
  } else {
    const counts = input.scanCounts;
    lines.push(
      `| ${SEVERITIES.map(upperFirst).join(" | ")} |`,
      `|${SEVERITIES.map(() => "---").join("|")}|`,
      `| ${SEVERITIES.map((s) => String(counts[s] ?? 0)).join(" | ")} |`,
    );
  }

  const secret = secretItems(input.secrets, "No secret values appear anywhere in this diff.");
  const forYou = [
    ...buildChecks(input),
    "Every edit keeps the app's behaviour the same.",
    ...secret.forYou,
  ];
  if (input.changes.some((c) => c.kind === "secret-removal")) {
    forYou.push("Rotate every secret that was hard-coded: the old values stay in the git history.");
  }
  if (input.addedDependencies.length > 0) {
    forYou.push("The new dependencies are needed and trustworthy.");
  }
  if (input.changes.some((c) => c.status === "pending")) {
    forYou.push('Finish the changes marked "to do" above (or push them to this branch).');
  }
  lines.push(...reviewListLines({ checked: secret.checked, forYou }, "section"));
  lines.push("", "---", "", PULL_REQUEST_FOOTER);
  return `${lines.join("\n")}\n`;
}
