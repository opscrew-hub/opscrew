/**
 * The app's values on a second computer (#580). OpsCrew makes an app's passwords and secrets once
 * and keeps them on the computer that did, since GitHub gives a secret's value back to nobody. So a
 * computer without them would make new ones, and one with older ones would put those back: both are
 * stopped here, before anything is asked or changed. {@link requireKnownValues} looks whether the
 * app exists, {@link requireNewestValues} compares GitHub's date of each secret with the one kept,
 * and {@link requireSameValues} compares with the values themselves where OpsCrew can read them.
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
async function givenNames(
  deps: PhaseDeps,
  options: { terminalToo?: true } = {},
): Promise<ReadonlySet<string>> {
  const file = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if ((deps.interactive && options.terminalToo !== true) || !file) return new Set();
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
  options: { copied?: false } = {},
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
          : options.copied === false
            ? `Run \`${again}\` on the computer that set the app up, which has them.${file}`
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

/** One value OpsCrew generated for the app: a variable of its own, or a service's secret. */
export interface GeneratedValue {
  /** The app's variable; none for a service's secret. */
  variable?: string;
  service?: string;
  secret?: string;
}

/** Reads the value this computer keeps of a generated one, if any. */
export async function keptGeneratedValues(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<(one: GeneratedValue) => string | undefined> {
  const kept = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  return ({ variable, service = "", secret = "" }) => {
    if (variable !== undefined) return kept.env?.[variable];
    const kind = plan.services.find(({ name }) => name === service)?.kind;
    return kind === "postgres" && secret === "password"
      ? kept.dbPassword
      : kept.services?.[service]?.[secret];
  };
}

/**
 * For a target where OpsCrew can compare the app's generated values with this computer's (an
 * account's settings file, a stack's fingerprints, a Swarm's services). Stops when the app has one
 * this computer doesn't know, or another one than it keeps: `again` would replace it. For another
 * one, the user can say in a terminal, by typing the app's name, that this computer's is right.
 * @throws OpsCrewError `PHASE_PRECONDITION`, naming the values, never showing one.
 */
export async function requireSameValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    /** Where the app has them, in the messages: "on the hosting account". */
    where: string;
    /**
     * Whether the app has `kept`, this computer's value of `one`; `undefined` when it has none (a
     * variable new in the plan). `kept` is `undefined` when this computer has none.
     */
    same: (one: GeneratedValue, kept: string | undefined) => boolean | undefined;
    /** The values file counts in a terminal too (a target that asks for no value). */
    fileInTerminal?: true;
    /** `false`: provision makes no recovery copy for this target. */
    copied?: false;
  },
): Promise<void> {
  const given = await givenNames(deps, input.fileInTerminal === true ? { terminalToo: true } : {});
  const keptOf = await keptGeneratedValues(deps, plan);
  const unknown = { app: new Set<string>(), services: new Set<string>() };
  const other = new Set<string>();
  const look = (one: GeneratedValue, label: string, group: "app" | "services") => {
    const kept = keptOf(one);
    const same = input.same(one, kept);
    if (same === undefined || same) return;
    if (kept === undefined) unknown[group].add(label);
    else other.add(label);
  };
  for (const variable of generatedNames(plan, given).app) look({ variable }, variable, "app");
  for (const service of plan.services.filter(({ enabled }) => enabled)) {
    for (const { name: secret } of serviceSecrets(service)) {
      look({ service: service.name, secret }, passwordOf(service.name), "services");
    }
  }
  if (unknown.app.size > 0 || unknown.services.size > 0) {
    const names = { app: [...unknown.app], services: [...unknown.services] };
    throw await unknownValues(
      deps,
      plan,
      names,
      input.again,
      input.copied === false ? { copied: false } : {},
    );
  }
  if (other.size === 0) return;
  const names = listText([...other]);
  await confirmOlder(deps, plan, {
    again: input.again,
    planOnly: input.planOnly,
    title: `Replace the values the app has ${input.where} with this computer's`,
    what: `This computer keeps other values of ${names} than the app has ${input.where}, so \`${input.again}\` would replace them, and the app could lose access to its own data.`,
    right: "you want this computer's values there",
    file: ownFileHint([...other]),
    ...(input.copied === false ? { copied: false } : {}),
  });
}

/** The values file as a way on, where it can give every value of `names` (none is a service's). */
function ownFileHint(names: readonly string[]): string {
  return names.every((name) => !name.startsWith("the password"))
    ? ` Or give the current ${listText([...names])} in the file that OPSCREW_APP_ENV_FILE names.`
    : "";
}

/**
 * This computer's values may be older than the app's: in a terminal the user confirms, by typing
 * the app's name, that they are the right ones; otherwise it stops, saying how the current ones
 * get here.
 */
async function confirmOlder(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    title: string;
    what: string;
    /** When this computer's values are the right ones. */
    right: string;
    file: string;
    copied?: false;
  },
): Promise<void> {
  const { again, what, file, right } = input;
  const restore = await restoreCommand(deps, plan);
  const fromCopy =
    restore !== undefined
      ? `If another computer changed them, run \`opscrew provision\` there and merge its pull request, which brings the recovery copy up to date; then here \`git pull\`, \`${restore}\` and \`${again}\` again. If you did that already, the copy in this checkout is older than the app's values: the other computer's copy must be pushed and merged first.`
      : `If another computer changed them, run \`${again}\` there.${input.copied === false ? "" : " This checkout has no recovery copy to bring them here."}`;
  if (deps.interactive && input.planOnly !== true) {
    const decision = await deps.approvals.request({
      kind: "github-secrets",
      title: input.title,
      details: [
        what,
        `Go on only when this computer has the right values: nobody else changed them, and ${right}.`,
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
    hint: `${fromCopy}${file} If this computer has the right values (${right}), run \`${again}\` in a terminal, which asks you to confirm it.`,
  });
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
    const scoped =
      client.ensurePipeline !== undefined ||
      (await client.environmentCapability(remote, { branch: plan.cicd.branch })).available;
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
  await confirmOlder(deps, plan, {
    again: input.again,
    planOnly: input.planOnly,
    title: `Put this computer's values back over newer secrets in ${repository}`,
    what: `${listText(secrets)} in GitHub ${newer.length === 1 ? "was" : "were"} stored again after this computer last did, so this computer may have older values of ${listText(names)}, and \`${input.again}\` would put them back.`,
    right:
      "an earlier run here was cut right after it stored them, or you changed a secret by hand and want OpsCrew's value back",
    file: ownFileHint(names),
  });
}
