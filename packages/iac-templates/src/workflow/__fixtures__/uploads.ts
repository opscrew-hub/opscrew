import type { DeployPlan } from "@opscrew/plan-schema";
import { testPlan } from "../../__fixtures__/plans";
import { shellQuote } from "../../runtime/services";
import { HERE } from "../env-files";
import { uploadDir } from "../shared";
import { uploadPlace } from "../uploads";

/**
 * The shell text of an upload of `files` (name to text) to the app's folder `dir` and of its step
 * into place, as a deploy on the machine itself does it. `cut` ends that step right after the first
 * of its lines that holds this text, as a lost machine would.
 */
export function uploadText(
  dir: string,
  files: Record<string, string>,
  cut?: string,
  plan: DeployPlan = testPlan(),
): string {
  const up = uploadDir(dir);
  const place = uploadPlace(plan, dir, HERE);
  if (cut !== undefined) {
    const at = place.findIndex((line) => line.includes(cut));
    if (at < 0) throw new Error(`No line of the step holds: ${cut}`);
    place.splice(at + 1, 0, "  exit 1");
  }
  return [
    "upload_failed() { exit 1; }",
    `mkdir -p ${dir} && rm -rf ${up} && (umask 077 && mkdir ${up})`,
    ...Object.entries(files).map(
      ([name, text]) =>
        `mkdir -p "$(dirname ${up}/${name})" && printf '%s' ${shellQuote(text)} | (umask 077 && cat > ${up}/${name})`,
    ),
    ...place,
  ].join("\n");
}
