/**
 * Opens a pull request with OpsCrew's text, or brings the open one's up to date, after its own
 * approval. OpsCrew's part is replaced, what the user wrote stays ({@link withOwnPart}), and a host
 * with less room gets a shorter part.
 */
import type {
  GitPlatformChangeRequest,
  GitPlatformChangeRequestText,
  PhaseName,
} from "@opscrew/contracts";
import { isUserFacingError } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { sameText, withOwnPart } from "./merge-text";

/** A pull request's title and OpsCrew's part of its text. */
export interface ProposedText {
  title: string;
  body: string;
  /** Shorter forms of {@link body}, the longest first, for a host with less room. */
  shorter?: readonly string[];
}

/** An open pull request, as its host gives it; `body` is absent when it isn't the whole text. */
export type OpenRequest = Pick<GitPlatformChangeRequest, "number" | "url" | "body"> & {
  title?: string;
};

/** Where a pull request goes, and the host's calls for it. */
export interface RequestPlace {
  head: string;
  base: string;
  /** What the host calls it: `pull request`, `merge request`. */
  noun: string;
  text: GitPlatformChangeRequestText;
  phase?: PhaseName;
  /** The page to open one by hand, when the user says no. */
  byHand?: string;
  /** The open one from `head`. */
  find: () => Promise<OpenRequest | undefined>;
  create: (input: { title: string; body: string }) => Promise<{ number: number; url: string }>;
  update: (
    number: number,
    input: { title: string; body: string },
  ) => Promise<{ number: number; url: string }>;
}

/** What became of it: the open pull request, if any, and whether this run opened it. */
export interface RequestOutcome {
  request?: { number: number; url: string };
  created: boolean;
  /** False when the user said no. */
  approved: boolean;
}

/** How titles of OpsCrew's begin; any other one is the user's and stays. */
const OWN_TITLE =
  /^(?:OpsCrew: |Rotate the recovery copy's key$|Add OpsCrew deployment setup for )/;

/** What ends a text that had to be cut. */
const CUT =
  "*This text is cut here: the host allows no longer one. The changed files show the rest.*";

/** `part` cut after a line, so that `room` characters hold it with a note; `undefined`: no room. */
function cutPart(part: string, room: number): string | undefined {
  const kept: string[] = [];
  let length = CUT.length + 1;
  for (const line of part.split("\n")) {
    length += line.length + 1;
    if (length > room) break;
    kept.push(line);
  }
  const text = kept.join("\n").trim();
  return text === "" ? undefined : `${text}\n\n${CUT}`;
}

/** A part and the whole text with it. */
interface Written {
  part: string;
  whole: string;
}

/**
 * `proposed`'s parts in the text that says `open` now, the longest that fits first; the last one cut
 * when none fits, and none at all when the user's own words leave no room.
 */
function fitting(
  proposed: ProposedText,
  open: string,
  text: GitPlatformChangeRequestText,
): Written[] {
  const parts = [proposed.body, ...(proposed.shorter ?? [])];
  const write = (part: string): Written => ({
    part,
    whole: withOwnPart(open, part, text.comments),
  });
  const all = parts
    .map(write)
    .filter(({ whole }, at, every) => whole.length < (every[at - 1]?.whole.length ?? Infinity));
  const fits = all.filter(({ whole }) => whole.length <= text.maxLength);
  if (fits.length > 0) return fits;
  const last = all.at(-1) as Written;
  const room = text.maxLength - (last.whole.length - last.part.trim().length);
  const cut = cutPart(last.part, room);
  return cut === undefined ? [] : [write(cut)].filter((one) => one.whole.length <= text.maxLength);
}

/** Whether a host refused a text because it is too long: each says it in its own words. */
function refusedAsTooLong(error: unknown): boolean {
  if (!isUserFacingError(error)) return false;
  return /too (?:long|large|big)|\b413\b|maximum (?:length|size)|max(?:imum)? .{0,40}characters|exceed|longer than|at most \d+|\d+ characters/i.test(
    error.message,
  );
}

/**
 * Sends the first of `texts`; when the host refuses it as too long, the next shorter one, then the
 * shortest, before the refusal counts.
 */
async function send<T>(
  deps: Pick<PhaseDeps, "reporter">,
  texts: readonly Written[],
  call: (body: string) => Promise<T>,
): Promise<T> {
  const tries = [...new Set([texts[0], texts[1], texts.at(-1)])].filter(
    (one): one is Written => one !== undefined,
  );
  for (const [at, { whole }] of tries.entries()) {
    try {
      return await call(whole);
    } catch (error) {
      if (at === tries.length - 1 || !refusedAsTooLong(error)) throw error;
      deps.reporter.info("The host refused the text as too long, so OpsCrew sends a shorter one.");
    }
  }
  throw new Error("No text to send.");
}

type Deps = Pick<PhaseDeps, "approvals" | "audit" | "reporter">;

/**
 * Opens the pull request of `place.head`, or brings the open one up to date with `describe`'s text
 * (`undefined`: nobody can tell what the branch changes, so the open one keeps its text; a new one
 * gets `otherwise`'s). The open one is read again right before, so nothing the user wrote meanwhile
 * is lost; one whose whole text the host doesn't give is never written over. When title and text
 * already say it, nothing is asked or sent.
 */
export async function proposeChangeRequest(
  deps: Deps,
  place: RequestPlace,
  proposed: ProposedText | undefined,
  otherwise?: () => Promise<ProposedText>,
): Promise<RequestOutcome> {
  const open = await place.find();
  return open === undefined
    ? openRequest(deps, place, proposed ?? (await otherwise?.()))
    : updateRequest(deps, place, open, proposed);
}

const audited = (
  deps: Deps,
  place: RequestPlace,
  action: string,
  request: { number: number; url: string },
) =>
  deps.audit.append({
    kind: "git",
    actor: "opscrew",
    action,
    ...(place.phase !== undefined ? { phase: place.phase } : {}),
    target: request.url,
    decision: "approved",
    detail: `#${request.number}`,
  });

async function openRequest(
  deps: Deps,
  place: RequestPlace,
  proposed: ProposedText | undefined,
): Promise<RequestOutcome> {
  const { head, base, noun } = place;
  if (proposed === undefined) throw new Error(`No text for the ${noun} of ${head}.`);
  const { title } = proposed;
  const texts = fitting(proposed, "", place.text);
  const approval = await deps.approvals.request({
    kind: "pull-request",
    title: `Open the ${noun} "${title}" into ${base}`,
    details: texts[0]?.part ?? "",
  });
  if (!approval.approved) {
    deps.reporter.warn(
      `No ${noun} opened. Open one from ${head} into ${base} when you are ready${place.byHand === undefined ? "." : `: ${place.byHand}`}`,
    );
    return { created: false, approved: false };
  }
  const request = await send(deps, texts, (body) => place.create({ title, body }));
  await audited(deps, place, "pull-request", request);
  deps.reporter.success(`Opened ${request.url}`);
  return { request, created: true, approved: true };
}

async function updateRequest(
  deps: Deps,
  place: RequestPlace,
  open: OpenRequest,
  proposed: ProposedText | undefined,
): Promise<RequestOutcome> {
  const { noun } = place;
  const kept = `Pushed to the open ${noun} ${open.url}; its title and body stay as they were.`;
  const unchanged = { request: open, created: false, approved: true };
  if (proposed === undefined) {
    deps.reporter.warn(kept);
    return unchanged;
  }
  if (open.body === undefined) {
    deps.reporter.warn(
      `${kept} OpsCrew couldn't read its whole text, and writing a new one could delete words of yours, so the text may not name everything the ${noun} changes now.`,
    );
    return unchanged;
  }
  const { body: now } = open;
  const texts = fitting(proposed, now, place.text);
  if (texts.length === 0) {
    deps.reporter.warn(
      `${kept} What is written there already leaves no room for what the ${noun} changes now.`,
    );
    return unchanged;
  }
  // A title the user gave it stays.
  const title =
    open.title === undefined || open.title === "" || OWN_TITLE.test(open.title)
      ? proposed.title
      : open.title;
  const [first] = texts as [Written, ...Written[]];
  if (title === (open.title ?? title) && texts.some(({ whole }) => sameText(whole, now))) {
    deps.reporter.success(
      `Pushed to the open ${noun} ${open.url}, whose title and text already say what it changes.`,
    );
    return unchanged;
  }
  const approval = await deps.approvals.request({
    kind: "pull-request",
    title: `Update the open ${noun} ${open.url} to "${title}"`,
    details: first.part,
  });
  if (!approval.approved) {
    deps.reporter.warn(kept);
    return { request: open, created: false, approved: false };
  }
  const request = await send(deps, texts, (body) => place.update(open.number, { title, body }));
  await audited(deps, place, "pull-request-update", request);
  deps.reporter.success(`Pushed to the open ${noun} ${open.url} and updated its title and body.`);
  return { request, created: false, approved: true };
}
