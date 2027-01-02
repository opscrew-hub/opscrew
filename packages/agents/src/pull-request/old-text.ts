/**
 * The texts and titles OpsCrew itself writes, recognised whole: a pull request keeps every word of
 * somebody's, so a line or title that differs from OpsCrew's in anything counts as theirs.
 */
import { CICD_HOSTS } from "@opscrew/plan-schema";
import { secretsPlace } from "../runners/words";
import { oldCommitsNote } from "../secrets/copy";
import { FILE_PHRASES, OUTSIDE_CHECK_WORKFLOW_PATH } from "./files";

/** The names OpsCrew's own texts of a pull request have in them. */
export interface OwnNames {
  app: string;
  /** The paths the pull request changes. */
  paths: readonly string[];
}

const quote = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const oneOf = (texts: readonly string[]): string => `(?:${texts.map(quote).join("|")})`;

/** The patterns' parts that differ: each takes only what OpsCrew put there. */
const PATH = "[^`\\s]+";
const PLAN = "opscrew/(?:[^`\\s]+/)?plan\\.yaml";
const COPY = "opscrew/(?:[^`\\s]+/)?secrets\\.sops\\.json";
const SOPS = "opscrew/\\.sops\\.yaml";
const NAME = "[\\w.:/-]+";
/** `a`, `a and b`, `a, b and c`. */
const NAMES = `${NAME}(?:, ${NAME})*(?: and ${NAME})?`;
const FLAGS = "(?: --(?:app|env) [\\w-]+)*";
const VERSION = "\\d+\\.\\d+\\.\\d+(?:[-+][\\w.-]+)?";
/** Where the deploy secrets are kept, on every Git host. */
const KEPT = oneOf([
  "on the app's own server",
  ...new Set(
    Object.keys(CICD_HOSTS).map(
      (provider) => `in ${secretsPlace({ provider: provider as keyof typeof CICD_HOSTS })}`,
    ),
  ),
]);

/** A pattern for a whole line, from the text with its parts that differ as `{{name}}`. */
function whole(text: string, parts: Readonly<Record<string, string>> = {}): RegExp {
  const source = text
    .split(/(\{\{\w+\}\})/)
    .map((piece) => {
      const name = /^\{\{(\w+)\}\}$/.exec(piece)?.[1];
      return name === undefined ? quote(piece) : (parts[name] as string);
    })
    .join("");
  return new RegExp(`^${source}$`);
}

/** The last line of the texts OpsCrew wrote before it marked its part. */
const OLD_END = new RegExp(`^Opened by OpsCrew(?: ${VERSION}\\.)?$`);

/** How those texts began, beside the first setup's, whose first line is the same today. */
const oldStarts = (app: string): RegExp[] => [
  whole(
    "This pull request updates the deployment of **{{app}}** that OpsCrew generated from `{{plan}}`:",
    { app: quote(app), plan: PLAN },
  ),
  whole(
    "This pull request writes the pipeline files of **{{app}}** again from `{{plan}}` (`opscrew workflows update`), so they follow its `cicd.skipPaths` and `app.sharedPaths`. It changes no infrastructure, server, DNS record, or GitHub secret, variable or environment.",
    { app: quote(app), plan: PLAN },
  ),
  whole(
    "`opscrew db promote` made the standby of {{names}} the primary. This pull request publishes what follows from it: the plan (`{{plan}}`) and the deployment files that say where {{run}}.",
    { names: NAMES, plan: PLAN, run: oneOf(["that database runs", "those databases run"]) },
  ),
  whole(
    "The rotation of {{names}} of {{app}} in {{place}} is done; merging this tells the other computers you work from.",
    { names: NAMES, app: quote(app), place: NAME },
  ),
  whole("This {{noun}} moves the encrypted recovery copy of this app's secrets to a new age key.", {
    noun: oneOf(["pull request", "merge request"]),
  }),
  whole(
    `This pull request removes \`${OUTSIDE_CHECK_WORKFLOW_PATH}\`, the outside check \`opscrew verify\` started from GitHub's network for apps served from home. \`opscrew destroy\` removed **{{app}}**, the last app of this repository at home, so nothing uses it any more.`,
    { app: quote(app) },
  ),
];

/** The lines only those older texts had. */
const OLD_LINES: readonly RegExp[] = [
  whole(
    "- `{{copy}}`: the encrypted recovery copy of what OpsCrew keeps on your computer for this app ({{holds}}). Only the age keys `{{sops}}` names open it{{names}}",
    {
      copy: COPY,
      sops: SOPS,
      holds: oneOf([
        "its generated secrets, the deploy key, the infrastructure state and its records",
        "its records, the infrastructure state",
      ]),
      names: oneOf([
        ".",
        "; the names of the files in it are readable. `opscrew secrets restore` rebuilds them on another computer.",
      ]),
    },
  ),
  whole("- `{{copy}}`: the encrypted recovery copy, brought up to date.", { copy: COPY }),
  whole("- `{{copy}}`: the copy, encrypted again to the new key.", { copy: COPY }),
  whole("- `{{sops}}`: the keys that open the recovery copy (its recipients).", { sops: SOPS }),
  whole("- `{{sops}}`: the keys that open the copy from now on. {{backup}}", {
    sops: SOPS,
    backup: oneOf([
      "The backup key is dropped.",
      "The backup key, if there is one, is kept.",
      "The backup key is replaced.",
    ]),
  }),
  whole(
    "- `.gitattributes`: keeps the recovery copy's line endings as they are on every computer.",
  ),
  whole("- `{{path}}`: keeps the copy's line endings as they are.", { path: PATH }),
  whole("- `{{path}}`: when {{what}} was rotated (no value).", {
    path: PATH,
    what: oneOf(["it", "the key"]),
  }),
  whole(
    "- The plan and the infrastructure's variables, where the rotation changed them (public keys only).",
  ),
  whole("- `{{plan}}`: the deployment plan, with OpsCrew's records of the deployment.", {
    plan: PLAN,
  }),
  whole("- `{{plan}}`: the deployment plan.", { plan: PLAN }),
  whole(
    `- \`${OUTSIDE_CHECK_WORKFLOW_PATH}\`: removed, since no app of this repository is at home any more.`,
  ),
  whole(
    `- \`${OUTSIDE_CHECK_WORKFLOW_PATH}\`: the outside check, which \`opscrew verify{{flags}}\` starts. From GitHub's network, outside your home, it requests the site on ports 80 and 443 and logs only each try's status code. It has no permissions, secrets or actions, changes nothing and never gets your home's address. Every app of this repository at home uses this one file.`,
    { flags: FLAGS },
  ),
  whole("{{title}}:", { title: oneOf(["Checked by OpsCrew", "For you to check"]) }),
  whole(
    "- [ ] OpsCrew's secret rules found no secret value in the files this pull request changes.",
  ),
  whole("- [ ] Every action the workflow uses is pinned to a commit SHA{{rest}}", {
    rest: oneOf([".", ", and you trust the owners of those that are not GitHub's own."]),
  }),
  whole("- [ ] The workflow also uses actions by {{names}}: check that you trust them.", {
    names: NAMES,
  }),
  whole("Nothing else is needed before merging: the deploy secrets are stored {{kept}}.", {
    kept: KEPT,
  }),
  whole(
    "OpsCrew has no record of storing the deploy secrets {{kept}}, so a deploy would fail. **Before merging, run `opscrew provision{{flags}}` in a terminal in the project directory.**",
    { kept: KEPT, flags: FLAGS },
  ),
  whole(
    "OpsCrew has no record of storing the build's values in GitHub Actions, so the image would be built without them. **Before merging, run `opscrew provision{{flags}}` in a terminal in the project directory** to store them.",
    { flags: FLAGS },
  ),
  whole(
    "Merging it deploys nothing by itself: a new version goes live with `opscrew provision{{flags}}`, once the workflow has built its image.",
    { flags: FLAGS },
  ),
  whole(
    "Merging it deploys the same code once, because the deploy workflow is in its own push filter. To skip that run, put `[skip ci]` in the merge commit's message.",
  ),
  whole(
    "The deploys of **{{key}}** are paused until `opscrew provision{{flags}}` runs again after the merge, so merging this deploys nothing by itself.",
    { key: NAME, flags: FLAGS },
  ),
];

/** The older lists of files by what they are; each path has to be one the branch changes. */
const OLD_LIST = whole("- {{label}}: {{paths}}{{more}}.", {
  label: `(?:${oneOf([
    "The infrastructure code (works with OpenTofu and Terraform)",
    "The scheduled check",
    "The deploy workflow",
    "The runbook and reports",
    "The runtime the app runs with",
    "Other files",
  ])}|The app's Kubernetes manifests, which \`opscrew provision${FLAGS}\` applies, never the workflow)`,
  paths: `(\`${PATH}\`(?:, \`${PATH}\`)*)`,
  more: "(?: and \\d+ more)?",
});

const BARE_PATH = /^- (`[^`]+`)$/;

/** Whether `line` lists paths as an older text did, and only ones the branch changes. */
function listsPaths(line: string, paths: readonly string[]): boolean {
  const listed = (OLD_LIST.exec(line) ?? BARE_PATH.exec(line))?.[1];
  return listed?.split(", ").every((path) => paths.includes(path.slice(1, -1))) === true;
}

/** The sentence on older commits has the copy's path in it, without quotes. */
function isOldCommitsNote(line: string): boolean {
  const path = new RegExp(`^Older commits of (${COPY}) `).exec(line)?.[1];
  return path !== undefined && line === oldCommitsNote(path);
}

/** A box somebody ticked is carried over, so a tick isn't a change of the text. */
const unticked = (line: string) => line.trimEnd().replace(/^(\s*[-*] )\[[xX]\] /, "$1[ ] ");

const linesOf = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(unticked)
    .filter((line) => line !== "");

/**
 * Whether `text`, which has no markers, is one an older OpsCrew wrote and nobody changed: each of
 * its lines is, whole, one that those had or `part` has. Anything else has somebody's own words.
 */
export function isOldText(text: string, part: string, own: OwnNames): boolean {
  const lines = linesOf(text);
  const [first, last] = [lines[0], lines.at(-1)];
  if (first === undefined || last === undefined || !OLD_END.test(last)) return false;
  const now = new Set(linesOf(part));
  if (!now.has(first) && !oldStarts(own.app).some((start) => start.test(first))) return false;
  return lines
    .slice(1, -1)
    .every(
      (line) =>
        now.has(line) ||
        OLD_LINES.some((pattern) => pattern.test(line)) ||
        listsPaths(line, own.paths) ||
        isOldCommitsNote(line),
    );
}

const COUNT = "\\d+ environment variables?";

/** Whether `title` is, whole, one that OpsCrew gives the pull requests of `app`. */
export function isOwnTitle(title: string, app: string): boolean {
  const parts = {
    app: quote(app),
    count: COUNT,
    names: NAMES,
    place: NAME,
    phrase: oneOf([...Object.values(FILE_PHRASES), "the pipeline files"]),
  };
  return [
    "OpsCrew: deployment infrastructure for {{app}}",
    "OpsCrew: update the deployment of {{app}}",
    "OpsCrew: add {{count}} for {{app}}",
    "OpsCrew: remove {{count}} for {{app}}",
    "OpsCrew: change {{count}} for {{app}}",
    "OpsCrew: new values for {{count}} of {{app}}",
    "OpsCrew: {{phrase}} for {{app}}",
    "OpsCrew: the promotion of {{names}} for {{app}}",
    "OpsCrew: rotated {{names}} of {{app}} in {{place}}",
    "OpsCrew: remove the outside check",
    "OpsCrew: prepare the app for deployment",
    "Add OpsCrew deployment setup for {{app}}",
    "Rotate the recovery copy's key",
  ].some((text) => whole(text, parts).test(title.trim()));
}
