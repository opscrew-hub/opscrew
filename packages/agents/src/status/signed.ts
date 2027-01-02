/**
 * What `status` shows of the releases that an app's server picks up by itself (`environment.signedReleases`,
 * feature 123, FR-12312): its last look at the Git host, the last signed release, and the tags it refused,
 * each with the key's name and why. The server's own record says all of it.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { signedReleaseUnit } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import {
  readSignedRecord,
  type SignedRecord,
  type SignedRefusal,
  type SignedTry,
} from "../release/signed/record";
import { shortCommit } from "../release/show";

/** The signed releases, as `opscrew_status`'s data has them. */
export interface SignedState {
  /** When the server last looked at the Git host (ISO 8601). */
  lookedAt?: string;
  last?: SignedTry;
  /** Those refused since the last release that the server tried, newest first. */
  refused: SignedRefusal[];
}

/** The server looks each minute, and a look or a release may take a while. */
const LATE_MS = 10 * 60_000;
/** Refused tags that are shown. */
const SHOWN = 3;

const keyOf = (key: string | undefined): string =>
  key === undefined
    ? "without a good signature"
    : key.startsWith("SHA256:")
      ? `signed with the unknown key ${key}`
      : `signed with ${key}`;

function lastLine({ at, number, outcome, commit, key, text }: SignedTry): string {
  const words = {
    started: "runs since",
    released: "went live",
    failed: "failed",
    interrupted: "was interrupted",
  }[outcome];
  return `  The last signed release, number ${number}${commit === undefined ? "" : ` (${shortCommit(commit)}${key === undefined ? "" : `, signed with ${key}`})`}, ${words} ${formatUtc(at)}.${text === undefined ? "" : ` ${text}`}`;
}

/** The lines and the data of `record`; `undefined` stands for a server without signed releases. */
export function signedReport(
  plan: DeployPlan,
  record: SignedRecord | undefined,
  flag: string,
): { lines: string[]; signed?: SignedState } {
  if (record === undefined) {
    return {
      lines: [
        `  Signed releases: the plan has them, and the server isn't set up for them yet. \`opscrew provision${flag}\` does that.`,
      ],
    };
  }
  const { looked, tries, refusals, now } = record;
  const last = tries.at(-1);
  const refused = refusals.filter(({ at }) => last === undefined || at >= last.at).reverse();
  const busy = last?.outcome === "started";
  const late =
    !busy && (looked === undefined || Date.parse(now) - Date.parse(looked.at) > LATE_MS);
  const timer = `\`systemctl status ${signedReleaseUnit(plan.app.name, "timer")}\``;
  const more = refused.length - SHOWN;
  return {
    lines: [
      `  Signed releases: the server looks for them each minute. ${looked === undefined ? "It hasn't looked yet." : `Last look ${formatUtc(looked.at)}: ${looked.text}`}`,
      ...(late ? [`  That is too long ago: on the server, ${timer} says why.`] : []),
      ...(last === undefined ? [] : [lastLine(last)]),
      ...refused
        .slice(0, SHOWN)
        .map(
          ({ at, number, key, reason }) =>
            `  Refused release ${number} (${keyOf(key)}) ${formatUtc(at)}. ${reason}`,
        ),
      ...(more > 0 ? [`  And ${more} more refused since then.`] : []),
    ],
    signed: {
      ...(looked === undefined ? {} : { lookedAt: looked.at }),
      ...(last === undefined ? {} : { last }),
      refused,
    },
  };
}

/** Reads the record over `shell`; nothing for an environment without signed releases. */
export async function signedStatus(
  shell: RemoteExec,
  plan: DeployPlan,
  flag: string,
): Promise<{ lines: string[]; signed?: SignedState }> {
  if (plan.environment?.signedReleases === undefined) return { lines: [] };
  return signedReport(plan, await readSignedRecord(shell, plan), flag);
}
