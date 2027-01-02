/**
 * The one-line marker on each file OpsCrew generates for a pipeline (feature 061, plan design 1):
 * which OpsCrew wrote it, from which template revision, and the digest of what it wrote, so a later
 * write can tell its own untouched copy from one edited by hand.
 */
import { sha256Hex } from "@opscrew/core";
import { IMAGE_PIN } from "../pins-carry";
import { splitDashboardBlock } from "./dashboard-block";

export {
  AFFECTED_REVISIONS,
  type AffectedRevision,
  affectedAdvisories,
  affectedRepairHint,
} from "./affected";
export {
  DASHBOARD_ENVIRONMENT,
  type DashboardBlock,
  type DashboardSplit,
  joinDashboardBlock,
  MAX_DASHBOARD_BYTES,
  MAX_DASHBOARD_PIPELINES,
  splitDashboardBlock,
} from "./dashboard-block";

/**
 * Each template's revision. Bump a template's number whenever its output changes (other than a pin
 * refresh); the deploy steps and the check script render with their workflow and share one id each.
 */
export const TEMPLATE_REVISIONS = {
  "gha-deploy": 30,
  "gha-preview": 4,
  "gha-check": 3,
  "gha-outside-check": 1,
  "gha-portainer": 8,
  "gha-own-swarm": 2,
  "gha-cloudflare-workers": 3,
  "gha-pages": 2,
  "gha-hosting": 2,
  "gha-sftp": 4,
  "gha-kubernetes": 2,
  "gitlab-kubernetes": 2,
  "gitlab-deploy": 29,
  "gitlab-root": 1,
  "forgejo-gitea-deploy": 36,
  "azure-pipelines-deploy": 30,
  "bitbucket-deploy": 29,
  "deploy-steps": 36,
  "encrypted-reader": 1,
  "check-script": 14,
  "linuxgsm-ports": 3,
} as const satisfies Record<string, number>;

/** A template id of {@link TEMPLATE_REVISIONS}. */
export type TemplateId = keyof typeof TEMPLATE_REVISIONS;

const REVISIONS_0215 = { "gha-deploy": 10, "deploy-steps": 14, "gha-check": 2, "check-script": 5 };

/**
 * The revisions of a pipeline and its scripts in releases whose OpsCrew could still write the one
 * without the other (issue #749), which tell such a mix in a repository ({@link sameVersion}). From
 * 0.2.18 on they change together, so no release is added here.
 */
const RELEASED_REVISIONS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  "0.2.14": { "gha-deploy": 2, "deploy-steps": 2, "gha-check": 1, "check-script": 2 },
  "0.2.15": REVISIONS_0215,
  "0.2.16": REVISIONS_0215,
  "0.2.17": REVISIONS_0215,
};

/** The one template whose file the dashboard adds to. */
const BITBUCKET_TEMPLATE: TemplateId = "bitbucket-deploy";

/** What a marker says. `digest` is `sha256:<hex>` of {@link contentDigest}. */
export interface Marker {
  generator: string;
  template: string;
  revision: number;
  digest: string;
}

/** The comment a marker is written with: `#` for YAML and shell, `//` for JavaScript. */
export type MarkerSyntax = "#" | "//";

/** How an existing copy relates to what OpsCrew would write (see {@link classifyCopy}). */
export type CopyState = "recognized" | "edited" | "unknown" | "newer";

/** A marker line, parsed strictly. */
const MARKER =
  /^(?:#|\/\/) opscrew: generator=(\S+) template=(\S+)@(\d+) digest=(sha256:[0-9a-f]{64})$/;
/** Any line that is meant as a marker, even one edited out of shape. */
const MARKER_LIKE = /^(?:#|\/\/) opscrew:/;
/** `owner/name[/path]@<commit>`, with or without the ` # <tag>` comment Dependabot keeps. */
// An action may be named by its full address, `https://<host>/owner/name@<commit>`, as Forgejo and
// Gitea workflows do for actions they mirror; the host stays part of what is hashed.
const ACTION_COMMIT =
  /(?<![\w./-])((?:https?:\/\/[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@[0-9a-f]{40}(?: # \S+)?/g;

/** `text`'s lines with LF endings, and the index of the marker's place (after a shebang). */
function lines(text: string): { lines: string[]; at: number } {
  const all = text.replace(/\r\n/g, "\n").split("\n");
  return { lines: all, at: all[0]?.startsWith("#!") ? 1 : 0 };
}

/** The marker's line for `marker`. */
export function markerLine(marker: Marker, syntax: MarkerSyntax): string {
  return `${syntax} opscrew: generator=${marker.generator} template=${marker.template}@${marker.revision} digest=${marker.digest}`;
}

/** The marker on `text`'s first line (its second after a shebang), or undefined. */
export function parseMarker(text: string): Marker | undefined {
  const { lines: all, at } = lines(text);
  const match = MARKER.exec(all[at] ?? "");
  if (!match) return undefined;
  const [, generator, template, revision, digest] = match as unknown as string[];
  return {
    generator: generator as string,
    template: template as string,
    revision: Number(revision),
    digest: digest as string,
  };
}

/** `text`, or OpsCrew's part of its Bitbucket file when the dashboard's follows it unharmed. */
function ownText(text: string): string {
  if (parseMarker(text)?.template !== BITBUCKET_TEMPLATE) return text;
  const split = splitDashboardBlock(text);
  return split.problem === undefined ? split.own : text;
}

/** `text` without its marker line, with LF endings. */
function body(text: string): string {
  const { lines: all, at } = lines(text);
  if (MARKER_LIKE.test(all[at] ?? "")) all.splice(at, 1);
  return all.join("\n");
}

/**
 * `sha256:<hex>` of `text` without its marker line, with LF endings, and with every action pin
 * written `owner/name@<pin>` and every image pin `image@<pin>`, so a pin bump leaves it unchanged.
 * The dashboard's own pipelines at the end of OpsCrew's Bitbucket file are left out while they are
 * as the dashboard wrote them ({@link splitDashboardBlock}): changed by hand, they count as an edit.
 */
export function contentDigest(text: string): string {
  const normalized = body(ownText(text))
    .replace(ACTION_COMMIT, (_text, action: string) => `${action}@<pin>`)
    .replace(IMAGE_PIN, (_text, repo: string) => `${repo}@<pin>`);
  return `sha256:${sha256Hex(normalized)}`;
}

/**
 * `file` with its marker added on the first line (the second after a shebang), or its existing
 * marker replaced, for OpsCrew version `generator`. JavaScript files take `//`, the rest `#`.
 */
export function stampMarker<F extends { path: string; content: string }>(
  file: F & { template: { id: string; revision: number } },
  generator: string,
): F {
  const syntax: MarkerSyntax = /\.m?js$/.test(file.path) ? "//" : "#";
  const line = markerLine(
    {
      generator,
      template: file.template.id,
      revision: file.template.revision,
      digest: contentDigest(file.content),
    },
    syntax,
  );
  const { lines: all, at } = lines(body(file.content));
  all.splice(at, 0, line);
  return { ...file, content: all.join("\n") };
}

/** `[major, minor, patch]` of a version such as `0.2.14` or `0.2.14-dev.<sha>`. */
function release(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

/** Whether version `a` is a higher release than `b`, by major.minor.patch only. */
function isHigher(a: string, b: string): boolean {
  const [ra, rb] = [release(a), release(b)];
  if (ra === undefined || rb === undefined) return false;
  const diff = ra.findIndex((n, i) => n !== rb[i]);
  return diff !== -1 && (ra[diff] as number) > (rb[diff] as number);
}

/**
 * How the `existing` copy relates to `rendered`, the stamped file OpsCrew would write now:
 * - with a marker whose digest matches its content, `recognized`, or `newer` when a higher OpsCrew
 *   version than `rendered`'s wrote it;
 * - with a marker whose digest does not match, `edited`;
 * - without a marker, `recognized` when its content equals `rendered`'s apart from pins, else
 *   `unknown`.
 */
export function classifyCopy(existing: string, rendered: string): CopyState {
  const marker = parseMarker(existing);
  if (marker === undefined) {
    return contentDigest(existing) === contentDigest(rendered) ? "recognized" : "unknown";
  }
  if (marker.digest !== contentDigest(existing)) return "edited";
  const running = parseMarker(rendered)?.generator;
  return running !== undefined && isHigher(marker.generator, running) ? "newer" : "recognized";
}

/**
 * Whether the files of one pipeline with the markers `a` and `b` can be of one OpsCrew version,
 * told by `running`, the version of this CLI. Two of the same template are when their revision is
 * the same: a new revision writes each of them again. Of two templates, a version whose revisions
 * are known (this one's, and {@link RELEASED_REVISIONS}) wrote either both or none. Without such a
 * version nothing says they aren't, so the answer is yes. A file edited since keeps its marker, so
 * it counts as the version it came from.
 */
export function sameVersion(a: Marker, b: Marker, running: string): boolean {
  if (a.template === b.template) return a.revision === b.revision;
  return [a, b].every(({ generator, template, revision }) => {
    const written: Readonly<Record<string, number>> | undefined =
      generator === running ? TEMPLATE_REVISIONS : RELEASED_REVISIONS[generator];
    if (written?.[template] !== revision) return true;
    return [a, b].every((m) => (written[m.template] ?? m.revision) === m.revision);
  });
}
