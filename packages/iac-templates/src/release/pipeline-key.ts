/**
 * Which keys open an app's server as the deploy user, and which of them its old pipeline had or could
 * open (feature 123, FR-12302). Both are read from the server, so every computer sees the same.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { appDir } from "../edge";
import { shellQuote } from "../runtime/services";
import { RELEASE_HOME } from "./local-image";

const PIPELINE_KEY = `${RELEASE_HOME}/pipeline-key`;

const noteOf = (plan: DeployPlan) => `${appDir(plan)}/${PIPELINE_KEY}`;

/** Notes the `SHA256:…` fingerprint of the deploy key the pipeline has, before anything of it goes. */
export function notePipelineKeyScript(plan: DeployPlan, fingerprint: string): string {
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new Error("not a key's fingerprint");
  const note = noteOf(plan);
  return [
    "set -eu",
    "umask 077",
    `mkdir -p ${appDir(plan)}/${RELEASE_HOME}`,
    `printf '%s\\n' ${shellQuote(fingerprint)} > ${note}.new`,
    `mv -f ${note}.new ${note}`,
    "",
  ].join("\n");
}

/** Removes the note: the environment has a pipeline again. */
export const forgetPipelineKeyScript = (plan: DeployPlan): string => `rm -f ${noteOf(plan)}`;

/**
 * Prints `pipeline=<the noted fingerprint>` when there is one, `login=<line>` for each line of the
 * files sshd takes the deploy user's keys from, and `read=yes` once it has read them all.
 */
export function serverLoginsScript(plan: DeployPlan): string {
  return [
    "set -eu",
    `if [ -e ${noteOf(plan)} ]; then printf '%s\\n' "pipeline=$(head -n 1 ${noteOf(plan)})"; fi`,
    'for keys in "$HOME/.ssh/authorized_keys" "$HOME/.ssh/authorized_keys2"; do',
    `  if [ -e "$keys" ]; then sed -e '/^[[:space:]]*$/d' -e '/^[[:space:]]*#/d' -e 's/^/login=/' "$keys"; fi`,
    "done",
    "echo read=yes",
    "",
  ].join("\n");
}
