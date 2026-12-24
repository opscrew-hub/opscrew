/**
 * The app's values on a second computer (#580). OpsCrew makes an app's passwords and secrets once
 * and keeps them on the computer that did, since GitHub gives a secret's value back to nobody. So a
 * computer without them would make new ones, and one with older ones would put those back: both are
 * stopped here, before anything is asked or changed. {@link requireKnownValues} looks whether the
 * app exists, {@link requireNewestValues} compares GitHub's date of each secret with the one kept.
 */
import { isAbsolute, join } from "node:path";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  isBuildValue,
  serviceEnvSecret,
  serviceSecrets,
  siteEnvSecret,
} from "@opscrew/iac-templates";
import { type DeployPlan, isServerlessTarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { folderCopyPath, readFolder, readRepositoryCopy } from "../secrets/store";
import { parseDotenv } from "../shared/app-env";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import {
  type DatedRepository,
  keptSecretDate,
  readSecretDates,
  secretUpdatedAt,
} from "../shared/secret-dates";
import { hasDeployment } from "../shared/server-address";
import type { GitHubSetup } from "./credentials";
import { type GitPlatformSetup, platformEnvironmentName } from "./git-platform";
import { deploySecretPlace, placeText, readSecretsRecord, type SecretPlace } from "./secrets";

const NOTHING = "Nothing was changed.";

const passwordOf = (service: string) => `the password of ${service}`;

/** The names in the values file a script gives (`OPSCREW_APP_ENV_FILE`); none in a terminal. */
async function givenNames(deps: PhaseDeps): Promise<ReadonlySet<string>> {
  const file = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if (deps.interactive || !file) return new Set();
  const text = await readTextIfExists(isAbsolute(file) ? file : join(deps.paths.root, file));
  const values = parseDotenv(text ?? "");
  return new Set([...values].filter(([, value]) => value !== "").map(([name]) => name));
}

/** What OpsCrew generated for the plan's app, by its names in messages; `given` ones left out. */
function generatedNames(plan: DeployPlan, given: ReadonlySet<string>) {
  return {
    app: plan.app.env
      .filter((v) => v.source === "generated" && !given.has(v.name))
      .map((v) => v.name),
    services: plan.services
      .filter((service) => service.enabled && serviceSecrets(service).length > 0)
      .map((service) => passwordOf(service.name)),
  };
}

/** The recovery copy a restore on this computer would read: the command for it, if there is one. */
async function restoreCommand(deps: PhaseDeps, plan: DeployPlan): Promise<string | undefined> {
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const restore = `opscrew secrets restore${flags}`;
  if ((await readRepositoryCopy(deps.paths)) !== undefined) return restore;
  const folder = await readFolder(deps.paths);
  if (folder === undefined) return undefined;
  const copy = folderCopyPath(folder, plan.app.name);
  return (await readTextIfExists(copy)) === undefined ? undefined : `${restore} --from "${copy}"`;
}

/** The stop for `names`, generated values this computer doesn't have while the app does. */
async function unknownValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: { app: readonly string[]; services: readonly string[] },
  again: string,
): Promise<OpsCrewError> {
  const restore = await restoreCommand(deps, plan);
  const file =
    names.services.length === 0
      ? ` Or give ${listText([...names.app])} in the file that OPSCREW_APP_ENV_FILE names.`
      : "";
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app is set up already, but this computer doesn't have the values OpsCrew generated for it (${listText([...names.app, ...names.services])}), so \`${again}\` would give it new ones and it could lose access to its own data. ${NOTHING}`,
    {
      hint:
        restore !== undefined
          ? `Run \`${restore}\` here with your age key, then \`${again}\` again; or run it on the computer that set the app up.${file}`
          : `This checkout has no recovery copy of them. Run \`${again}\` on the computer that set the app up; it also makes the recovery copy, which brings them here once you merged and pulled it.${file}`,
    },
  );
}

/**
 * Stops when this computer keeps none of the app's generated values, something would be generated,
 * and `there` finds the app already set up; read-only.
 * @throws OpsCrewError `PHASE_PRECONDITION`, naming the values, never showing one.
 */
export async function requireKnownValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { again: string; there: () => Promise<boolean> | boolean },
): Promise<void> {
  const kept = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  if (
    kept?.dbPassword !== undefined ||
    Object.keys(kept?.env ?? {}).length > 0 ||
    Object.keys(kept?.services ?? {}).length > 0
  ) {
    return;
  }
  const names = generatedNames(plan, await givenNames(deps));
  if (names.app.length === 0 && names.services.length === 0) return;
  if (await input.there()) throw await unknownValues(deps, plan, names, input.again);
}

/**
 * Whether the app is set up: its settings are on its server (`facts`, when provision looked), or
 * GitHub or the other Git host holds them for an app that was applied.
 */
export async function appSetUp(
  plan: DeployPlan,
  look: {
    facts?: Pick<HostFacts, "runtimeFiles"> | undefined;
    github?: GitHubSetup | undefined;
    gitPlatform?: Pick<GitPlatformSetup, "client" | "remote"> | undefined;
  },
): Promise<boolean> {
  const files = ["app.env", ...plan.services.map((service) => `${service.name}.env`)];
  if (
    look.facts?.runtimeFiles.some(
      (file) => file.app === plan.app.name && file.kind === "file" && files.includes(file.name),
    )
  ) {
    return true;
  }
  if (!hasDeployment(plan)) return false;
  const { github, gitPlatform } = look;
  if (github !== undefined) {
    const { api, owner, repo } = github;
    for (const { place } of valueSecrets(plan)) {
      const there =
        place.environment === undefined
          ? await api.actionsSecretExists(owner, repo, place.name)
          : await api.environmentSecretExists(owner, repo, place.environment, place.name);
      if (there) return true;
    }
  }
  if (gitPlatform !== undefined) {
    const { client, remote } = gitPlatform;
    const scoped = (await client.environmentCapability(remote, { branch: plan.cicd.branch }))
      .available;
    return client.secretExists(
      remote,
      deploySecretName(plan, DEPLOY_SECRETS.appEnv),
      scoped ? { environment: platformEnvironmentName(plan) } : {},
    );
  }
  return false;
}

/** GitHub's secrets that hold the app's values, each with the names of the values in it. */
function valueSecrets(plan: DeployPlan): { place: SecretPlace; app: string[]; service?: string }[] {
  const read = new Set(deploySecretNamesFor(plan));
  const own = plan.app.env.filter((variable) => variable.source !== "derived");
  if (isServerlessTarget(plan.target)) {
    // A site's are repository secrets, one for each variable.
    return own
      .filter(({ name }) => read.has(siteEnvSecret(name)))
      .map(({ name }) => ({
        place: { name: deploySecretName(plan, siteEnvSecret(name)) },
        app: [name],
      }));
  }
  const names = (build: boolean) =>
    own.filter((variable) => isBuildValue(variable) === build).map(({ name }) => name);
  // The build's two stay repository secrets beside a GitHub environment.
  const build = [DEPLOY_SECRETS.buildEnv, DEPLOY_SECRETS.buildSecrets].map((name) => ({
    secret: name,
    place: { name: deploySecretName(plan, name) },
    app: names(true),
  }));
  const services = plan.services
    .filter((service) => service.enabled && serviceSecrets(service).length > 0)
    .map(({ name }) => {
      const secret = serviceEnvSecret(name);
      return { secret, place: deploySecretPlace(plan, secret), app: [], service: name };
    });
  const app = {
    secret: DEPLOY_SECRETS.appEnv,
    place: deploySecretPlace(plan, DEPLOY_SECRETS.appEnv),
    app: names(false),
  };
  return [app, ...build, ...services]
    .filter(({ secret }) => read.has(secret))
    .map(({ secret: _secret, ...rest }) => rest);
}

/**
 * Stops when GitHub got one of the secrets that hold the app's values after this computer last
 * stored it, since `again` would put this computer's older values back: something else stored it
 * (another computer, a run in GitHub Actions, somebody by hand), or a run of this computer was cut
 * right after it stored it. By GitHub's date alone, compared for equality with the one kept. In a
 * terminal the user can say, by typing the app's name, that this computer's values are the right
 * ones. A secret without a kept date (stored by an earlier OpsCrew) stops nothing, and is said once.
 * @throws OpsCrewError `PHASE_PRECONDITION`, naming secrets and variables, never a value.
 */
export async function requireNewestValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: DatedRepository,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    /** Values the command itself sets, which it needs no older one of. */
    sets?: readonly string[];
  },
): Promise<void> {
  const dates = await readSecretDates(deps.paths);
  const repository = `${github.owner}/${github.repo}`;
  if (dates === undefined) {
    const stored = await readSecretsRecord(deps);
    if (stored?.repo === repository && stored.names.length > 0) {
      deps.reporter.info(
        "OpsCrew can't tell whether another computer changed the app's secrets in GitHub since this one stored them: it was an earlier OpsCrew that did. From the next time it stores them on, it can.",
      );
    }
    return;
  }
  const given = new Set([...(await givenNames(deps)), ...(input.sets ?? [])]);
  const newer: { place: SecretPlace; names: string[] }[] = [];
  for (const { place, app, service } of valueSecrets(plan)) {
    const kept = keptSecretDate(dates, github, place);
    if (kept === undefined) continue;
    const now = await secretUpdatedAt(github, place);
    // One that is gone from GitHub is stored again.
    if (now === undefined || now === kept.updatedAt) continue;
    const names = [
      ...app.filter((name) => !given.has(name)),
      ...(service === undefined ? [] : [passwordOf(service)]),
    ];
    if (names.length > 0) newer.push({ place, names });
  }
  if (newer.length === 0) return;
  const names = [...new Set(newer.flatMap((secret) => secret.names))];
  const secrets = newer.map(({ place }) => placeText(place));
  const what = `${listText(secrets)} in GitHub ${newer.length === 1 ? "was" : "were"} stored again after this computer last did, so this computer may have older values of ${listText(names)}, and \`${input.again}\` would put them back.`;
  const restore = await restoreCommand(deps, plan);
  const fromCopy =
    restore === undefined
      ? `If another computer stored them, run \`${input.again}\` there. This checkout has no recovery copy to bring them here.`
      : `If another computer stored them, run \`opscrew provision\` there and merge its pull request, which brings the recovery copy up to date; then here \`git pull\`, \`${restore}\` and \`${input.again}\` again. If you did that already, the copy in this checkout is older than what GitHub has: the other computer's copy must be pushed and merged first.`;
  const file = newer.every(({ names: all }) =>
    all.every((name) => !name.startsWith("the password")),
  )
    ? ` Or give the current ${listText(names)} in the file that OPSCREW_APP_ENV_FILE names.`
    : "";
  if (deps.interactive && input.planOnly !== true) {
    const decision = await deps.approvals.request({
      kind: "github-secrets",
      title: `Put this computer's values back over newer secrets in ${repository}`,
      details: [
        what,
        "Go on only when this computer has the right values: nobody else changed them, and an earlier run here was cut right after it stored them, or you changed a secret by hand and want OpsCrew's value back.",
        fromCopy,
      ].join("\n"),
      confirmPhrase: plan.app.name,
    });
    if (decision.approved) return;
    throw new OpsCrewError("APPROVAL_REFUSED", `${what} ${NOTHING}`, {
      hint: `${fromCopy}${file}`,
    });
  }
  throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${NOTHING}`, {
    hint: `${fromCopy}${file} If this computer has the right values (an earlier run here was cut right after it stored them, or somebody changed the secret by hand), run \`${input.again}\` in a terminal, which asks you to confirm it.`,
  });
}
