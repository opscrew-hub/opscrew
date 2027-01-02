/** The parts every first setup's pull request shares, and its shorter forms. */
import type { DeployPlan } from "@opscrew/plan-schema";
import { SOPS_CONFIG_PATH } from "../secrets/store";
import { comparePlans } from "./plan-changes";
import { planWords, WHOLE_FIELDS } from "./plan-words";

/** The line on the recovery copy at `path`, when it is in the pull request. */
const recoveryCopyLine = (path: string) =>
  `- \`${path}\`: an encrypted copy of what OpsCrew keeps on your computer for this app, which \`opscrew secrets restore\` opens on another one. Only the age keys \`${SOPS_CONFIG_PATH}\` names open it; the names of the files in it are readable.`;

/** The environment variables the app gets, by name and never with a value. */
function variablesLine(plan: DeployPlan): string[] {
  const { variables } = planWords(
    comparePlans({ app: { env: [] } }, { app: { env: plan.app.env } }, WHOLE_FIELDS),
    { redact: (text) => text, serviceTitle: () => undefined, most: 40 },
  );
  return variables.map(
    (line) =>
      `- ${line.replace("**Environment variables added:**", "The app's environment variables:")}`,
  );
}

/** The lines after the list of files: the recovery copy, when it is there, and the variables. */
export const setupLines = (plan: DeployPlan, recoveryCopy: string | undefined): string[] => [
  ...(recoveryCopy === undefined ? [] : [recoveryCopyLine(recoveryCopy)]),
  ...variablesLine(plan),
];

/** A line of the list of files: its name has a `/` or a `.`, which no variable's has. */
const FILE_LINE = /^- `[^`]*[/.][^`]*`/;
const REVIEW_TITLE = /^(?:Checked by OpsCrew|For you to check):$/;

/** `lines` without the empty ones that follow another, or a colon that announces nothing. */
function tidy(lines: readonly string[]): string {
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/:\n\n(?!- )/g, ".\n\n")
    .trim();
}

/** `body` without its list of files, then also without its review lists, for a host with less room. */
export function shorterSetupBodies(body: string): string[] {
  const noFiles = body.split("\n").filter((line) => !FILE_LINE.test(line));
  const noLists = noFiles.filter((line) => !REVIEW_TITLE.test(line) && !/^- \[[ x]\] /.test(line));
  return [tidy(noFiles), tidy(noLists)];
}
