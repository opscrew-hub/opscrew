/**
 * The public build values in the app's folder on its server (feature 123): a build that a signed tag
 * starts has no user's computer to ask, so every release from one leaves them there as they are now.
 */
import { sha256Hex } from "@opscrew/core";
import { appDir, BUILD_VALUES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { BuildInputs } from "../build/values";
import { onServer, type Run } from "../follow";

/** The file's text: a line `NAME=value` for each. */
export const buildValuesText = (inputs: Pick<BuildInputs, "public">): string =>
  Object.entries(inputs.public)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");

/** Writes `file` from stdin, whole or not at all. */
export function keepValuesScript(plan: DeployPlan, text: string): string {
  const file = `${appDir(plan)}/${BUILD_VALUES}`;
  return [
    "set -eu",
    "umask 077",
    `cat > ${file}.new`,
    `if [ "$(sha256sum < ${file}.new | cut -d ' ' -f 1)" != ${sha256Hex(text)} ]; then rm -f ${file}.new; echo "The connection was lost before the build values arrived." >&2; exit 1; fi`,
    `mv -f ${file}.new ${file}`,
    "",
  ].join("\n");
}

/** Leaves the values on the server of an environment that releases what is signed. */
export async function keepBuildValues(
  run: Run,
  plan: DeployPlan,
  inputs: Pick<BuildInputs, "public">,
): Promise<void> {
  if (plan.deployment.signedReleases === undefined) return;
  const text = buildValuesText(inputs);
  await onServer(
    run,
    run.server.shell,
    keepValuesScript(plan, text),
    "The public build values could not be stored on the server. Nothing was released. It said",
    text,
  );
}
