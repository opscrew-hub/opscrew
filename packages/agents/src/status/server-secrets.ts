/**
 * Where the deploy secrets of an environment with `environment.secrets: server` are (feature 122,
 * FR-12211), as `status`, `values list`, `verify` and `drift` say it. Read-only and by names, the
 * set's version id and its date alone: none of them reads a value.
 */
import type { DeploySecretsLook } from "@opscrew/connector-ssh-host";
import type { CheckResult } from "@opscrew/contracts";
import { errorText, listText } from "@opscrew/core";
import { type DeployPlan, onGitHub, releasedByUser, secretsOnServer } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { HostDifference } from "../drift/host";
import { commandFlags } from "../environments/choice";
import type { AgentSource } from "../provision/agent";
import { type GitPlatformSetup, setupGitPlatform } from "../provision/git-platform";
import { protectionText, reachLeft, stillReachable } from "../provision/off-pipeline";
import { placeText } from "../provision/secrets";
import {
  lookAtServerSecrets,
  movingBack,
  recordedHostCopies,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import { type SecretHost, secretsLeftAtHost } from "../provision/server-secrets-move";
import type { ProvisionServices } from "../provision/types";
import { checkResult } from "../shared/check-results";
import { keptStoreVersion } from "../shared/secret-dates";

const flagsOf = ({ paths: { root, environment, app } }: Pick<PhaseDeps, "paths">) =>
  commandFlags(root, environment, app);

/** The section of `opscrew status` on where the deploy secrets are; none for an app that never had them on its server. */
export async function deploySecretsStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: ServerSecretsServices,
): Promise<string[]> {
  const back = await movingBack(deps, plan);
  if (!back && !secretsOnServer(plan)) return [];
  const provision = `\`opscrew provision${await flagsOf(deps)}\``;
  if (back) {
    return [
      `Deploy secrets: at the Git host again, and still on your server until the deploys read them there. Once a deploy has passed, ${provision} removes the server's.`,
    ];
  }
  let look: DeploySecretsLook;
  try {
    ({ look } = await lookAtServerSecrets(deps, plan, services));
  } catch (error) {
    return [
      deps.redactor.redact(
        `Deploy secrets: on your server, which couldn't be read for them now. ${errorText(error)}`,
      ),
    ];
  }
  if (look.state !== "whole") {
    return [
      `Deploy secrets: ${look.state === "none" ? "meant to be on your server, which has none" : "on your server, but damaged or open to others there"}. ${provision} writes them.`,
    ];
  }
  const left = releasedByUser(plan) ? [] : ((await recordedHostCopies(deps, plan)) ?? []);
  return [
    `Deploy secrets: on your server${look.time === undefined ? "" : `, written ${look.time}`}.${look.used === undefined ? ` No ${releasedByUser(plan) ? "release" : "deploy"} has read them yet.` : ""}`,
    ...(left.length === 0
      ? []
      : [
          `  The Git host still has ${left.length === 1 ? "one" : left.length} of them from before. ${look.used === undefined ? `Once a deploy has read the server's, ${provision}` : provision} deletes ${left.length === 1 ? "it" : "them"} there.`,
        ]),
  ];
}

/**
 * Whether the Git host still has a part in what runs on the app's server, for an app its user releases
 * (feature 123, FR-12302); none for any other.
 */
export async function protectionStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: ServerSecretsServices,
): Promise<string[]> {
  if (!releasedByUser(plan)) return [];
  const left = await stillReachable(deps, plan, services === undefined ? {} : { services });
  return (await protectionText(deps, plan, left)).split("\n");
}

/** The repository's GitHub coordinates, and a client when this computer has a token. */
type GitHubHere = { client?: unknown; repo?: { owner: string; repo: string } };

/** The plan's Git host as the checks ask it, or why it can't be asked here. */
async function hostHere(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: GitHubHere,
  client?: GitPlatformSetup["client"],
): Promise<AgentSource | string> {
  if (!onGitHub(plan.cicd)) {
    return setupGitPlatform(deps, plan, {
      mayRefuse: true,
      ...(client === undefined ? {} : { client }),
    });
  }
  return github.client === undefined || github.repo === undefined
    ? "no GitHub token or repository was found here."
    : { api: github.client as never, ...github.repo };
}

/**
 * Warns while the protection of an app its user releases isn't on yet, with what is missing: in `verify`
 * and `secure`. `undefined` for any other app.
 */
export async function pipelineGoneCheck(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    github: GitHubHere;
    client?: GitPlatformSetup["client"] | undefined;
    services?: ProvisionServices;
  },
): Promise<CheckResult | undefined> {
  if (!releasedByUser(plan)) return undefined;
  const host = await hostHere(deps, plan, input.github, input.client).catch((error: unknown) =>
    deps.redactor.redact(errorText(error)),
  );
  const left = await stillReachable(deps, plan, {
    ...(input.services === undefined ? {} : { services: input.services }),
    ...(typeof host === "string"
      ? {}
      : { host: { defaultBranch: plan.cicd.branch, ...host } as SecretHost }),
  });
  const missing = [
    ...left,
    ...(typeof host === "string"
      ? [`OpsCrew couldn't ask the Git host for its secrets: ${host.replace(/\.$/, "")}`]
      : []),
  ];
  const check = (status: CheckResult["status"], message: string, remediation?: string) =>
    checkResult(
      "pipeline-gone",
      "The Git host can't change what runs on the server",
      "high",
      status,
      message,
      remediation === undefined ? {} : { remediation },
    );
  if (missing.length === 0) {
    return check(
      "pass",
      "No pipeline deploys the app, and the Git host has no login to its server. Look at each commit before you release it: whoever takes over the Git host can still change the code.",
    );
  }
  return check(
    "warn",
    `The protection isn't on yet, or OpsCrew couldn't see that it is: ${missing.join("; ")}.`,
    `Run \`opscrew provision${await flagsOf(deps)}\`, which takes away what is left of the old pipeline, and merge its pull request.`,
  );
}

/**
 * Warns while the Git host still has a secret that the plan keeps on the app's server, by its name;
 * `undefined` for any other plan. `github` is the repository there with a client when this computer has
 * a token; another Git host is asked through its own.
 */
export async function hostCopiesCheck(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: GitHubHere,
  client?: GitPlatformSetup["client"],
): Promise<CheckResult | undefined> {
  // `pipelineGoneCheck` says it for an app its user releases.
  if (!secretsOnServer(plan) || releasedByUser(plan)) return undefined;
  const result = (status: CheckResult["status"], message: string, remediation?: string) =>
    checkResult(
      "deploy-secrets-host",
      "The Git host has no copy of the server's deploy secrets",
      "medium",
      status,
      message,
      remediation === undefined ? {} : { remediation },
    );
  const provision = `\`opscrew provision${await flagsOf(deps)}\``;
  const unknown = (why: string) =>
    result(
      "warn",
      `OpsCrew couldn't ask the Git host whether it still has them: ${why}`,
      `Set the Git host's token on this computer, then run the command again. ${provision} deletes what is left there.`,
    );
  try {
    const host = await hostHere(deps, plan, github, client);
    if (typeof host === "string") return unknown(host);
    const { places, unread } = await secretsLeftAtHost(deps, plan, host);
    if (places.length > 0) {
      return result(
        "warn",
        `It still has ${listText(places.map(placeText))}, which the deploys no longer need there once one has read the server's.`,
        `Let a deploy pass, then run ${provision}: it asks, then deletes them and names the values to replace.`,
      );
    }
    return unread === undefined
      ? result("pass", "It has only what the build reads.")
      : unknown(`this token can't look into the GitHub environment ${unread}.`);
  } catch (error) {
    return unknown(deps.redactor.redact(errorText(error)));
  }
}

/**
 * What came back, or was never taken away, of the pipeline of an app its user releases: a runner, a
 * login at the Git host or the pipeline's file would let the Git host change what runs there again
 * (feature 123). None for any other app.
 */
export async function pipelineDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  notes: string[],
): Promise<HostDifference[]> {
  const { left, unseen } = await reachLeft(deps, plan, { services });
  if (unseen !== undefined) notes.push(`${unseen}.`);
  if (left.length === 0) return [];
  return [
    {
      area: "server",
      title: "The Git host can't change what runs on the server",
      detail: `The plan has no pipeline deploy the app, but ${left.join("; ")}. Provision takes away what is left, and merging its pull request the pipeline itself.`,
      restoredByProvision: true,
    },
  ];
}

const LEFT_BESIDE =
  "A write that was cut off left the folder of another set there, with its values, which nothing reads.";

/** What differs of the set on the app's server from the one this computer wrote; none for any other plan. */
export async function deploySecretsDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ServerSecretsServices | undefined,
  notes: string[],
): Promise<HostDifference[]> {
  const kept = await keptStoreVersion(deps.paths);
  if (await movingBack(deps, plan)) {
    notes.push(
      `The plan keeps the deploy secrets at the Git host again, and the app's server still has its set. \`opscrew provision${await flagsOf(deps)}\` removes it once the deploys no longer read it.`,
    );
    return [];
  }
  if (!secretsOnServer(plan)) return [];
  const difference = (detail: string, restoredByProvision: boolean): HostDifference[] => [
    {
      area: "deploy-secrets",
      title: "The app's deploy secrets on its server",
      detail,
      restoredByProvision,
    },
  ];
  try {
    const { look, ours } = await lookAtServerSecrets(deps, plan, services);
    if (look.state === "damaged") {
      return difference(
        "A file of the set is missing, or others than the deploy user can read it. If others could read it, replace the values too.",
        true,
      );
    }
    if (look.state === "none") {
      // A plan that turned it on and wasn't provisioned since has none yet.
      if (kept !== undefined) {
        return difference(
          `The set this computer wrote is gone, so the next ${releasedByUser(plan) ? "release" : "deploy"} stops.`,
          true,
        );
      }
      return look.left === true ? difference(LEFT_BESIDE, true) : [];
    }
    if (ours) return look.left === true ? difference(LEFT_BESIDE, true) : [];
    return difference(
      kept === undefined
        ? "This computer has no record of writing the set there. Bring it here: `git pull`, then `opscrew secrets restore`."
        : "Something else wrote another set since this computer last did. Bring its values here: `git pull`, then `opscrew secrets restore`.",
      false,
    );
  } catch (error) {
    notes.push(
      deps.redactor.redact(
        `OpsCrew could not check the deploy secrets on the app's server. ${errorText(error)}`,
      ),
    );
    return [];
  }
}
