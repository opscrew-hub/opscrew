/**
 * The app's values on a second computer (#580). OpsCrew makes an app's passwords and secrets once
 * and keeps them on the computer that did, since GitHub gives a secret's value back to nobody. So a
 * computer without them would make new ones, and one with older ones would put those back: both are
 * stopped here, before anything is asked or changed. {@link requireKnownValues} looks whether the
 * app exists, {@link requireNewestValues} compares GitHub's date of each secret with the one kept,
 * and {@link requireSameValues} compares with the values themselves where OpsCrew can read them.
 *
 * Nobody is left without a way on: in a terminal the user may confirm, by typing the app's name, that
 * the app gets this computer's values or new ones, told what that breaks. Not for a service whose
 * data keeps its password, which OpsCrew can't change there: the user is told where the value is and
 * how to bring it here. Scripts and MCP clients stop.
 */
import { isAbsolute, join } from "node:path";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import { exists, listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  isBuildValue,
  portainerSecretVariables,
  portainerStackName,
  secretVariables,
  serviceEnvSecret,
  serviceSpec,
  siteEnvSecret,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isHostingTarget,
  isManagedCloudTarget,
  isServerlessTarget,
} from "@opscrew/plan-schema";
import type { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { isOwnSwarmPlan } from "../own/swarm";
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
import { readAppValues } from "../values/record";
import type { GitHubSetup } from "./credentials";
import { type GitPlatformSetup, platformEnvironmentName } from "./git-platform";
import { deploySecretPlace, placeText, readSecretsRecord, type SecretPlace } from "./secrets";

const NOTHING = "Nothing was changed.";

const passwordOf = (service: string) => `the password of ${service}`;

/** Generated values of the app: its own variables, and the services with theirs, by name. */
interface Values {
  app: readonly string[];
  services: readonly string[];
}

/** `values` as messages name them. */
const labels = ({ app, services }: Values): string[] => [...app, ...services.map(passwordOf)];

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

/** What OpsCrew generated for the plan's app and something reads; `given` variables left out. */
function generatedNames(plan: DeployPlan, given: ReadonlySet<string>): Values {
  return {
    app: plan.app.env
      .filter((v) => v.source === "generated" && !given.has(v.name))
      .map((v) => v.name),
    services: plan.services
      .filter((service) => service.enabled && secretVariables(plan, service).length > 0)
      .map(({ name }) => name),
  };
}

/** Those of `services` whose data keeps the password, so that a new one would lock the app out. */
function lockedServices(plan: DeployPlan, services: readonly string[]): string[] {
  return plan.services
    .filter(({ name, kind }) => services.includes(name) && serviceSpec(kind).loginInData === true)
    .map(({ name }) => name);
}

/**
 * Where a person can read `values` of the running app, by the names they have there, and the
 * `generated_values.json` that holds them; `undefined` where nobody can (a site's are in GitHub).
 */
function runningValues(
  plan: DeployPlan,
  values: Values,
): { where: string; file: string } | undefined {
  const { target, app } = plan;
  if (
    isServerlessTarget(target) ||
    (isManagedCloudTarget(target) && !("compute" in target && target.compute === "ec2-compose"))
  ) {
    return undefined;
  }
  const portainer = target.provider === "portainer";
  const stack = portainerStackName(plan);
  const swarm = isOwnSwarmPlan(plan);
  /** Where the service `name` (the app: `app`) has its variables. */
  const placeOf = (name: string, server?: string) => {
    if (portainer) return `the stack ${stack} in Portainer`;
    if (swarm) return `\`docker service inspect ${stack}_${name}\` on the manager`;
    const on =
      server === undefined || server === APP_SERVER ? "the app's server" : `the server ${server}`;
    return `/srv/apps/${app.name}/${name}.env on ${on}`;
  };
  const names = new Map<string, string[]>();
  const at = (place: string, name: string) => names.set(place, [...(names.get(place) ?? []), name]);
  const file: z.input<typeof GeneratedValuesSchema> = {};
  for (const service of plan.services.filter(({ name }) => values.services.includes(name))) {
    const { name, kind } = service;
    for (const { secret, variable, before } of secretVariables(plan, service)) {
      // A stack's own variable holds the password alone.
      const inStack = portainerSecretVariables(plan).find(
        (one) => portainer && one.service === name && one.secret === secret,
      )?.variable;
      at(placeOf(name, service.server), inStack ?? variable);
      const value =
        inStack === undefined && before !== ""
          ? `<${variable} after ${before}>`
          : `<${inStack ?? variable}>`;
      if (kind === "postgres" && secret === "password") file.dbPassword = value;
      else {
        file.services = { ...file.services, [name]: { ...file.services?.[name], [secret]: value } };
      }
    }
  }
  for (const name of values.app) {
    at(
      isHostingTarget(target) ? "shared/.env in the app's folder on the account" : placeOf("app"),
      name,
    );
    file.env = { ...file.env, [name]: `<${name}>` };
  }
  return {
    where: listText([...names].map(([place, held]) => `${listText(held)} in ${place}`)),
    file: JSON.stringify(file),
  };
}

/** How the user brings `values` of the running app to this computer by hand; "" where nobody can. */
async function bringHint(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  values: Values,
  again: string,
): Promise<string> {
  const running = runningValues(plan, values);
  if (running === undefined) return "";
  const file = generatedValuesFile(deps);
  const beside = (await exists(file)) ? ", beside what it has" : "";
  return ` Or bring them yourself: the running app has ${running.where}. Write them into ${file} as \`${running.file}\`${beside}, then run \`${again}\` again.`;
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

/** The values file as a way on for the variables `names`, none of them a service's. */
function fileHint(names: readonly string[], options: { terminalToo?: boolean } = {}): string {
  const file = "file that OPSCREW_APP_ENV_FILE names can give";
  return options.terminalToo === true
    ? ` The ${file} the current ${listText([...names])} too.`
    : ` In a script, the ${file} the current ${listText([...names])} too.`;
}

/** Asks for the app's name in a terminal; `refused` says why it stops when the user doesn't type it. */
async function confirmByName(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { title: string; details: readonly string[]; refused: string; hint: string },
): Promise<void> {
  const decision = await deps.approvals.request({
    kind: "github-secrets",
    title: input.title,
    details: input.details.filter((line) => line !== "").join("\n"),
    confirmPhrase: plan.app.name,
  });
  if (decision.approved) return;
  throw new OpsCrewError("APPROVAL_REFUSED", `${input.refused} ${NOTHING}`, { hint: input.hint });
}

/**
 * The app has `values`, generated ones this computer doesn't have. In a terminal the user may
 * confirm new ones, told what they break; never for a service whose data keeps its password.
 * @throws OpsCrewError `PHASE_PRECONDITION`, or `APPROVAL_REFUSED`: how the values get here.
 */
async function confirmNew(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: Values,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    copied?: false;
    fileInTerminal?: true;
  },
): Promise<void> {
  const { again } = input;
  const what = `The app is set up already, but this computer doesn't have the values OpsCrew generated for it (${listText(labels(values))}), so \`${again}\` would give it new ones and it could lose access to its own data.`;
  const restore = await restoreCommand(deps, plan);
  const hint = `${
    restore !== undefined
      ? `Run \`${restore}\` here with your age key, then \`${again}\` again; or run it on the computer that set the app up.`
      : input.copied === false
        ? `Run \`${again}\` on the computer that set the app up, which has them.`
        : `This checkout has no recovery copy of them. Run \`${again}\` on the computer that set the app up; it also makes the recovery copy, which brings them here once you merged and pulled it.`
  }${await bringHint(deps, plan, values, again)}${
    values.services.length === 0
      ? fileHint(values.app, { terminalToo: input.fileInTerminal === true })
      : ""
  }`;
  const locked = lockedServices(plan, values.services);
  if (locked.length > 0) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${keepsItsPassword(locked)} ${NOTHING}`, {
      hint,
    });
  }
  if (!deps.interactive || input.planOnly === true) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${NOTHING}`, {
      hint: `${hint} If nobody has them any more, run \`${again}\` in a terminal, which asks you to confirm new ones.`,
    });
  }
  await confirmByName(deps, plan, {
    title: `Give ${plan.app.name} new values in place of ${listText(labels(values))}`,
    details: [
      what,
      values.app.length === 0
        ? ""
        : `With a new ${listText([...values.app])}, people are logged out, tokens the app issued stop working, and what it encrypted with the old value can't be read any more.`,
      values.services.length === 0
        ? ""
        : `With new passwords of ${listText([...values.services])}, everything else that logs in there with the old one stops working.`,
      `Go on only when nobody has the old values any more. ${hint}`,
    ],
    refused: what,
    hint,
  });
}

/** Why OpsCrew never replaces the password of `services`. */
function keepsItsPassword(services: readonly string[]): string {
  return `The data of ${listText([...services])} keeps the password it has, which OpsCrew can't change from here, so a new one would lock the app out.`;
}

/**
 * Stops when this computer keeps none of the app's generated values, something would be generated,
 * and `there` finds the app already set up; read-only. In a terminal the user may confirm new ones
 * ({@link confirmNew}), whose names it answers.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
 */
export async function requireKnownValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { again: string; planOnly?: boolean | undefined; there: () => Promise<boolean> | boolean },
): Promise<readonly string[]> {
  const kept = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  if (
    kept?.dbPassword !== undefined ||
    Object.keys(kept?.env ?? {}).length > 0 ||
    Object.keys(kept?.services ?? {}).length > 0
  ) {
    return [];
  }
  const values = generatedNames(plan, await givenNames(deps));
  if (labels(values).length === 0) return [];
  // The values file of a script gave them: only the record of the app's values has those.
  const keptOf = await keptGeneratedValues(deps, plan);
  const lost = {
    app: values.app.filter((variable) => keptOf({ variable }) === undefined),
    // Each provision writes the file, so without it a service's password is lost, not new.
    services: values.services,
  };
  if (lost.app.length < values.app.length && (kept !== undefined || values.services.length === 0)) {
    return [];
  }
  if (!(await input.there())) return [];
  await confirmNew(deps, plan, lost, input);
  return labels(lost);
}

/** One value OpsCrew generated for the app: a variable of its own, or a service's secret. */
export interface GeneratedValue {
  /** The app's variable; none for a service's secret. */
  variable?: string;
  service?: string;
  secret?: string;
}

/**
 * Reads the value this computer keeps of a generated one, if any: a variable the values file of a
 * script gave is only in the record of the app's values (`app_values.json`).
 */
export async function keptGeneratedValues(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<(one: GeneratedValue) => string | undefined> {
  const kept = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  const recorded = await readAppValues(deps);
  return ({ variable, service = "", secret = "" }) => {
    if (variable !== undefined) {
      return kept.env?.[variable] ?? recorded?.app[variable] ?? recorded?.build[variable];
    }
    const kind = plan.services.find(({ name }) => name === service)?.kind;
    return kind === "postgres" && secret === "password"
      ? kept.dbPassword
      : kept.services?.[service]?.[secret];
  };
}

/**
 * For a target where OpsCrew can compare the app's generated values with this computer's (an
 * account's settings file, a stack's fingerprints, a Swarm's services). Stops when the app has one
 * this computer doesn't know, or another one than it keeps: `again` would replace it. In a terminal
 * the user can confirm that, by typing the app's name, unless a service's data keeps its password.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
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
  const unknown = { app: [] as string[], services: [] as string[] };
  const other = { app: [] as string[], services: [] as string[] };
  const look = (one: GeneratedValue, name: string, group: "app" | "services") => {
    const kept = keptOf(one);
    const same = input.same(one, kept);
    if (same === undefined || same) return;
    const found = (kept === undefined ? unknown : other)[group];
    if (!found.includes(name)) found.push(name);
  };
  for (const variable of generatedNames(plan, given).app) look({ variable }, variable, "app");
  for (const service of plan.services.filter(({ enabled }) => enabled)) {
    for (const { secret } of secretVariables(plan, service)) {
      look({ service: service.name, secret }, service.name, "services");
    }
  }
  const { again, planOnly, where, copied, fileInTerminal } = input;
  const options = {
    again,
    planOnly,
    ...(copied === undefined ? {} : { copied }),
    ...(fileInTerminal === undefined ? {} : { fileInTerminal }),
  };
  if (labels(unknown).length > 0) await confirmNew(deps, plan, unknown, options);
  if (labels(other).length === 0) return;
  await confirmOlder(deps, plan, {
    ...options,
    values: other,
    title: `Replace the values the app has ${where} with this computer's`,
    what: `This computer keeps other values of ${listText(labels(other))} than the app has ${where}, so \`${again}\` would replace them, and the app could lose access to its own data.`,
    right: "you want this computer's values there",
    differ: true,
  });
}

/**
 * This computer's values may be older than the app's: in a terminal the user confirms, by typing
 * the app's name, that they are the right ones; otherwise it stops, saying how the current ones
 * get here. One that is another than a service's data keeps (`differ`) is never confirmed.
 */
async function confirmOlder(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    title: string;
    what: string;
    values: Values;
    /** When this computer's values are the right ones. */
    right: string;
    /** The app has others for sure, rather than maybe. */
    differ?: true;
    copied?: false;
    fileInTerminal?: true;
  },
): Promise<void> {
  const { again, what, right, values } = input;
  const restore = await restoreCommand(deps, plan);
  const fromCopy =
    restore !== undefined
      ? `If another computer changed them, run \`opscrew provision\` there and merge its pull request, which brings the recovery copy up to date; then here \`git pull\`, \`${restore}\` and \`${again}\` again. If you did that already, the copy in this checkout is older than the app's values: the other computer's copy must be pushed and merged first.`
      : `If another computer changed them, run \`${again}\` there.${input.copied === false ? "" : " This checkout has no recovery copy to bring them here."}`;
  const hint = `${fromCopy}${input.differ === true ? await bringHint(deps, plan, values, again) : ""}${
    values.services.length === 0
      ? fileHint(values.app, { terminalToo: input.fileInTerminal === true })
      : ""
  }`;
  const locked = lockedServices(plan, values.services);
  if (locked.length > 0 && input.differ === true) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${keepsItsPassword(locked)} ${NOTHING}`, {
      hint,
    });
  }
  // Only the user can compare a password that is on the server.
  const compare =
    locked.length === 0
      ? ""
      : `${keepsItsPassword(locked)} Compare first: the one in use is ${runningValues(plan, { app: [], services: locked })?.where ?? "in the service's environment"}, this computer's in ${generatedValuesFile(deps)}.`;
  if (deps.interactive && input.planOnly !== true) {
    return confirmByName(deps, plan, {
      title: input.title,
      details: [
        what,
        `Go on only when this computer has the right values: nobody else changed them, and ${right}.`,
        compare,
        fromCopy,
      ],
      refused: what,
      hint,
    });
  }
  throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${NOTHING}`, {
    hint: `${hint} If this computer has the right values (${right}), run \`${again}\` in a terminal, which asks you to confirm it.`,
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
    .filter((service) => service.enabled && secretVariables(plan, service).length > 0)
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
 * ones. A secret without a kept date stops nothing on a computer that stored the app's secrets
 * before (with an earlier OpsCrew, or under the repository's earlier name), which says so; one that
 * never did and still keeps values of the app stops as above, since they are left from somewhere.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming secrets and variables,
 * never a value.
 */
export async function requireNewestValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: DatedRepository,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    /** Values that need no look, by their names in messages: the command sets them itself. */
    sets?: readonly string[];
    /** The secrets the command writes, when not all of them. */
    writes?: readonly SecretPlace[];
  },
): Promise<void> {
  const { again, planOnly, writes } = input;
  const dates = await readSecretDates(deps.paths);
  const stored = await readSecretsRecord(deps);
  const keptOf = await keptGeneratedValues(deps, plan);
  const recorded = await readAppValues(deps);
  const settled = new Set([...(await givenNames(deps)), ...(input.sets ?? [])]);
  const newer: Dated[] = [];
  const undated: Dated[] = [];
  for (const { place, app, service } of valueSecrets(plan)) {
    if (writes?.some((one) => placeText(one) === placeText(place)) === false) continue;
    const values = {
      app: app.filter((name) => !settled.has(name)),
      services: service === undefined || settled.has(passwordOf(service)) ? [] : [service],
    };
    if (labels(values).length === 0) continue;
    const kept = keptSecretDate(dates, github, place);
    const now = await secretUpdatedAt(github, place);
    // One that is gone from GitHub is stored again.
    if (now === undefined || now === kept?.updatedAt) continue;
    (kept === undefined ? undated : newer).push({ place, values });
  }
  const repository = `${github.owner}/${github.repo}`;
  if (newer.length > 0) {
    const values = allValues(newer);
    await confirmOlder(deps, plan, {
      again,
      planOnly,
      values,
      title: `Put this computer's values back over newer secrets in ${repository}`,
      what: `${secretsText(newer)} in GitHub ${newer.length === 1 ? "was" : "were"} stored again after this computer last did, so this computer may have older values of ${listText(labels(values))}, and \`${again}\` would put them back.`,
      right:
        "an earlier run here was cut right after it stored them, or you changed a secret by hand and want OpsCrew's value back",
    });
  }
  const known = dates !== undefined || (stored?.names.length ?? 0) > 0;
  if (undated.length === 0 || (!known && !hasDeployment(plan))) return;

  const generated = new Set(generatedNames(plan, settled).app);
  const has = (name: string) =>
    (keptOf({ variable: name }) ?? recorded?.app[name] ?? recorded?.build[name]) !== undefined;
  // One of several is enough: another one is a login the plan adds to a service that runs.
  const hasSecret = (name: string) =>
    plan.services
      .filter((service) => service.name === name)
      .flatMap((service) => secretVariables(plan, service))
      .some(({ secret }) => keptOf({ service: name, secret }) !== undefined);
  const all = allValues(undated);
  if (!all.app.some(has) && !all.services.some(hasSecret)) return;
  // What only its own secret holds is no new value of the plan's: the app has one.
  const alone = isServerlessTarget(plan.target);
  const lost = {
    app: alone ? all.app.filter((name) => generated.has(name) && !has(name)) : [],
    services: all.services.filter((name) => !hasSecret(name)),
  };
  if (labels(lost).length > 0) await confirmNew(deps, plan, lost, { again, planOnly });
  const values = {
    app: all.app.filter((name) => (has(name) || generated.has(name)) && !lost.app.includes(name)),
    services: all.services.filter((name) => !lost.services.includes(name)),
  };
  if (labels(values).length === 0) return;
  const held = undated.filter(({ values: { app, services } }) =>
    labels(values).some((label) => labels({ app, services }).includes(label)),
  );
  if (known) {
    deps.reporter.info(
      `OpsCrew can't tell whether another computer changed ${secretsText(held)} in GitHub since this one stored ${held.length === 1 ? "it" : "them"}: this one keeps no date of ${held.length === 1 ? "it" : "them"} (an earlier OpsCrew stored ${held.length === 1 ? "it" : "them"}, or the repository had another name). From the next time it stores ${held.length === 1 ? "it" : "them"} on, it can.`,
    );
    return;
  }
  await confirmOlder(deps, plan, {
    again,
    planOnly,
    values,
    title: `Put this computer's values over the secrets in ${repository}`,
    what: `${secretsText(held)} in GitHub ${held.length === 1 ? "holds" : "hold"} the app's values, but this computer has no record that it ever stored ${held.length === 1 ? "it" : "them"}, so its own of ${listText(labels(values))} may be older ones, and \`${again}\` would put them in place of the app's.`,
    right: "you know that they are the ones the app has",
  });
}

/** A secret in GitHub, and the app's values in it. */
interface Dated {
  place: SecretPlace;
  values: Values;
}

const secretsText = (secrets: readonly Dated[]) =>
  listText(secrets.map(({ place }) => placeText(place)));

function allValues(secrets: readonly Dated[]): Values {
  const of = (group: keyof Values) => [...new Set(secrets.flatMap(({ values }) => values[group]))];
  return { app: of("app"), services: of("services") };
}
