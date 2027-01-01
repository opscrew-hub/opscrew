/** What a failure says once `opscrew values set` or `unset` has stored the values. */

import type { GitClient } from "@opscrew/connector-github";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";

/** What was done. "Stored", not "changed": a value set again may be the one that was there. */
export function storedWords(
  set: readonly string[],
  unset: readonly string[],
  environment: string,
): string {
  return [
    ...(set.length > 0 ? [`Stored ${listText([...set])} in ${environment}.`] : []),
    ...(unset.length > 0 ? [`Removed ${listText([...unset])} from ${environment}.`] : []),
  ].join(" ");
}

/**
 * Runs `work`, which comes after the values `names` of `environment` changed where the deploys read
 * them and on this computer. When it fails, the error says so, and what to do instead of taking the
 * values for unchanged: `next`, asked for only then, since it can depend on where the failure stopped.
 */
export async function afterValuesStored<T>(
  changed: {
    names: readonly string[];
    environment: string;
    next: string | (() => Promise<string>);
  },
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const known = isUserFacingError(error) ? error : undefined;
    const next = typeof changed.next === "string" ? changed.next : await changed.next();
    throw new OpsCrewError(
      (known?.code as OpsCrewError["code"] | undefined) ?? "INTERNAL",
      `The change to ${listText([...changed.names])} in ${changed.environment} is stored already, where the deploys read it and on this computer. What failed came after that: ${known?.message ?? errorText(error)}`,
      { hint: [known?.hint, next].filter(Boolean).join(" "), cause: error },
    );
  }
}

/**
 * The next step when the recovery copy or the pull request failed. Once the clone is on the deploy
 * branch, the files are there and only the rest of the pull request is missing: the same command
 * would refuse that branch. Before that, the same command brings both up to date, but leaves out a
 * plan it changed the first time: `opscrew provision` takes that.
 */
export async function retryAfterValues(input: {
  git: Pick<GitClient, "currentBranch">;
  /** The branch the files go to, and the one the pull request goes into. */
  branch: string | undefined;
  base: string;
  /** What the host calls a pull request. */
  noun: string;
  planChanged: boolean;
  flags: string;
}): Promise<string> {
  const { branch, base, noun, planChanged, flags } = input;
  const current = await input.git.currentBranch().catch(() => undefined);
  if (branch !== undefined && current === branch) {
    return `Once that is fixed, finish it from ${branch}, the branch this clone is on now: commit what \`git status\` still lists under opscrew/, run \`git push -u origin ${branch}\`, and open a ${noun} from it into ${base} if none is open.`;
  }
  return planChanged
    ? `Once that is fixed, run \`opscrew provision${flags}\`: it opens the ${noun} with opscrew/plan.yaml and the recovery copy.`
    : `Once that is fixed, run the same command again: it stores nothing twice and brings the recovery copy and the ${noun} up to date.`;
}
