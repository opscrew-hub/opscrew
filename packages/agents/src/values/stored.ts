/** What a failure says once `opscrew values set` or `unset` has stored the values. */
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";

/**
 * Runs `work`, which comes after the values `names` of `environment` changed where the deploys read
 * them and on this computer. When it fails, the error says so, and what to do instead of taking the
 * values for unchanged: `next`.
 */
export async function afterValuesStored<T>(
  changed: { names: readonly string[]; environment: string; next: string },
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const known = isUserFacingError(error) ? error : undefined;
    throw new OpsCrewError(
      (known?.code as OpsCrewError["code"] | undefined) ?? "INTERNAL",
      `The change to ${listText([...changed.names])} in ${changed.environment} is stored already, where the deploys read it and on this computer. What failed came after that: ${known?.message ?? errorText(error)}`,
      { hint: [known?.hint, changed.next].filter(Boolean).join(" "), cause: error },
    );
  }
}

/** The next step when the recovery copy or the pull request failed: the same command again. */
export const COPY_AFTER_VALUES =
  "Then run the same command again: it brings the recovery copy and the pull request up to date.";
