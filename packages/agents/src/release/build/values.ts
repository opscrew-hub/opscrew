/**
 * The values a release's build gets (feature 123, FR-12304): the public ones as this computer last
 * stored them, wherever the image is built, and for a build on this computer its own secret ones. A
 * build on the server reads those from the app's store there, and they never come here.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { isBuildValue } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { parseDotenv } from "../../shared";
import { readValuesFile, requireDecrypted } from "../../shared/values-file";
import { readAppValues } from "../../values/record";

export interface BuildInputs {
  /** In the image for anyone to read. */
  public: Record<string, string>;
  /** Only as secret mounts of one build on this computer. */
  secret: Record<string, string>;
}

const STOPPED = "Nothing was built, and nothing was changed.";

/**
 * The build values of `plan`, with its secret ones for a build on this computer. A value OpsCrew has no
 * record of comes from this terminal's environment, or from the file `OPSCREW_APP_ENV_FILE` names.
 * @throws OpsCrewError `INVALID_INPUT` for a value that is missing, or that no build can take.
 */
export async function buildInputs(
  deps: Pick<PhaseDeps, "paths" | "env" | "redactor">,
  plan: DeployPlan,
  place: "server" | "computer",
  /** Values about to change, which the build gets as they will be. */
  changed: Readonly<Record<string, string | undefined>> = {},
): Promise<BuildInputs> {
  const wanted = plan.app.env.filter(
    (value) => isBuildValue(value) && (place === "computer" || !value.secret),
  );
  const inputs: BuildInputs = { public: {}, secret: {} };
  if (wanted.length === 0) return inputs;
  const recorded = (await readAppValues(deps))?.build ?? {};
  const named = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  const text =
    named === undefined || named === ""
      ? undefined
      : await readValuesFile(deps, named, { from: "script", stopped: STOPPED });
  const given = text === undefined ? new Map<string, string>() : parseDotenv(text);
  const missing: string[] = [];
  for (const { name, secret, optional } of wanted) {
    const value =
      name in changed ? changed[name] : (recorded[name] ?? given.get(name) ?? deps.env[name]);
    if (value === undefined || value === "") {
      if (optional !== true) missing.push(name);
      continue;
    }
    // BuildKit's own settings: one of them chooses the program that builds the image.
    if (/^BUILDKIT_/.test(name) || (!secret && /[\r\n]/.test(value))) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The build value ${name} can't be passed to a build. ${STOPPED}`,
        {
          hint: /^BUILDKIT_/.test(name)
            ? "It is one of the build tool's own settings. Take it out of app.env in opscrew/plan.yaml."
            : "A public build value is one line. Change it with `opscrew values set`.",
        },
      );
    }
    if (secret) deps.redactor.addLiteral(value, "build-secret");
    inputs[secret ? "secret" : "public"][name] = value;
  }
  requireDecrypted({ ...inputs.public, ...inputs.secret }, STOPPED);
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `This computer has no value for ${listText(missing)}, which the image's build reads. ${STOPPED}`,
      {
        hint: `Set ${missing.length === 1 ? "it" : "them"} in this terminal's environment, or name a file that has ${missing.length === 1 ? "it" : "them"} with OPSCREW_APP_ENV_FILE, then try again.`,
      },
    );
  }
  return inputs;
}
