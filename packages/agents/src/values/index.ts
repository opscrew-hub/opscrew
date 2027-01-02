/**
 * `opscrew values` (048): changes an environment's app values without a full provision. Only the
 * GitHub secrets that carry them, OpsCrew's record of them (`./record`) and the plan's `app.env`
 * change, after a `github-secrets` approval that names them, as provision's secret step asks it.
 * No value is ever shown, logged, audited or written into the plan.
 */
import { posix } from "node:path";
import {
  ENCRYPTION_TOOLS,
  listText,
  OpsCrewError,
  orText,
  sha256Hex,
  toPosixRelative,
} from "@opscrew/core";
import { gitPlatformWording } from "@opscrew/git-platforms";
import {
  composeEnvironmentNames,
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  GAME_RCON_PASSWORD_SECRET,
  isBuildValue,
  isOwnSwarmPlan,
  nativeRconVariable,
  providerBucket,
  readsFromEncryptedFile,
  siteEnvSecret,
  VALUES_ONLY_INPUT,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  EnvVarNameSchema,
  ghcrImageFor,
  hasRemoteAppCopies,
  isClientExposedEnvName,
  isHostingTarget,
  isServerlessTarget,
  linuxGsmRconToken,
  publicServiceVariableNames,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { ghcrReadCredential } from "../localhost/image";
import type { GitHubSetup } from "../provision/credentials";
import { type GitPlatformSetup, warnIfUnmaskedSecret } from "../provision/git-platform";
import { requireNoMoveInProgress } from "../provision/guard";
import {
  appSetUp,
  requireKnownValues,
  requireNewestStore,
  requireNewestValues,
} from "../provision/known-values";
import { platformSecretsScope } from "../provision/platform-environment";
import {
  copyEnvSecrets,
  deleteSecretAt,
  deploySecretPlace,
  placeText,
  type SecretPlace,
  setSecretAt,
} from "../provision/secrets";
import {
  type ApprovedStoreWrite,
  approveServerSecrets,
  changedOnServer,
  requireMovedBack,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import { requireStorageKey } from "../provision/storage";
import type { ProvisionServices } from "../provision/types";
import { keptServiceSecrets } from "../replica/env-switches";
import { assertValuesCurrent } from "../rotate/record";
import { readPendingRotation, unfinishedRotation } from "../rotate/values-pending";
import { copyPath } from "../secrets/files";
import {
  appEnvText,
  buildLinesText,
  publicSplitSetting,
  removeFromEncrypted,
  type StorageLogin,
  serviceFilledNames,
  storageLoginValue,
  storageVariableKind,
} from "../shared/app-env";
import { ghcrPackage } from "../shared/github";
import { refuseMailServer } from "../shared/mail-server";
import { isCloudHost, managedCloudName, refuseOnCloud } from "../shared/managed-cloud";
import { writePlanIfChanged } from "../shared/plan-file";
import { mayGoBack, releaseText, runningRelease } from "../shared/running-release";
import { type DatedRepository, keptSecretDate, readSecretDates } from "../shared/secret-dates";
import { hasDeployment } from "../shared/server-address";
import { startPipeline, startWorkflow } from "../shared/start-run";
import { type EncryptedEnvNames, readEncryptedEnvNames } from "../shared/values-file";
import { bucketKeyVariable, type RecordedValues, readAppValues, writeAppValues } from "./record";
import {
  decideRedeploy,
  type RedeployDecision,
  redeployApprovalLines,
  valuesNextStepNote,
} from "./redeploy";
import { afterValuesStored, storedWords } from "./stored";

/** What `opscrew values set` or `unset` changes, by name: no value is read yet. */
export interface ValueNames {
  /** The names to set. */
  set: readonly string[];
  /** The names to remove. */
  unset: readonly string[];
  /** `--plain`: a name the plan doesn't have yet is added as not secret. */
  plain?: boolean;
  /** `--redeploy`: start the environment's deploy workflow afterwards (or wait for PR when needed). */
  redeploy?: boolean;
  /** `--redeploy-now`: deploy current branch immediately even when a PR is needed or open. */
  redeployNow?: boolean;
}

/** Where the environment's app values live in GitHub. */
type Kind = "server" | "site";

/** A change {@link checkValueChange} let through, for {@link changeAppValues}. */
export interface CheckedChange {
  names: ValueNames;
  kind: Kind;
  record: RecordedValues | undefined;
  /** The key of the plan's bucket at a provider, from where provision reads it each run. */
  storage?: StorageLogin;
  /** ` --app <key> --env <name>` as the commands it suggests name them. */
  flags: string;
}

/** The plan's variable `name`, if any. */
export function variableOf(plan: DeployPlan, name: string) {
  return plan.app.env.find((variable) => variable.name === name);
}

/** Where the app's values of a target that keeps none in GitHub live, for the refusal. */
function elsewhere(plan: DeployPlan): string | undefined {
  if (plan.environment?.previews !== undefined) return "in each preview's own values file";
  if (isHostingTarget(plan.target)) return "on the hosting account";
  if (plan.target.provider === "portainer") return "in the app's stack in your Portainer";
  if (plan.target.provider === "kubernetes") return "in a Secret in your Kubernetes cluster";
  if (isOwnSwarmPlan(plan)) return "in the app's stack on your Docker Swarm";
  if (plan.target.provider === "localhost") return "on this computer";
  return undefined;
}

const nothing = (message: string) => `${message} Nothing was changed.`;
export const refuse = (message: string, hint?: string) =>
  new OpsCrewError("INVALID_INPUT", nothing(message), hint ? { hint } : {});
const stop = (message: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", nothing(message), { hint });

/** Said under the app's values by `opscrew values list`; `undefined` for any other plan. */
export function serverSecretsNote(plan: Pick<DeployPlan, "environment">): string | undefined {
  return secretsOnServer(plan)
    ? "The app's settings are on your server, not at the Git host, which has only what the build reads."
    : undefined;
}

/**
 * What `opscrew values list` says of an environment whose runner decrypts files of the repository:
 * its values (FR-11610, FR-11611, FR-12705) and the files the app reads (FR-12707). `encrypted` is
 * the values file as `readEncryptedEnvNames` read it, if it could.
 */
export function encryptedValuesNote(
  plan: DeployPlan,
  encrypted?: EncryptedEnvNames,
): string | undefined {
  const { encryptedEnvFile: file, encryptedFiles = [] } = plan.environment ?? {};
  const notes: string[] = [];
  if (file !== undefined) {
    const change =
      encrypted === undefined
        ? ""
        : `; change them ${ENCRYPTION_TOOLS[encrypted.tool].change(file)}`;
    notes.push(
      `Values in ${file} stay encrypted on the Git host and are decrypted on the runner at deploy time${change}.`,
    );
    if (encrypted?.unread === true) {
      notes.push(
        `${file} is encrypted as a whole, so OpsCrew can't tell which variables it has, and this list doesn't say.`,
      );
    }
    if (!secretsOnServer(plan)) {
      notes.push(
        "OpsCrew's own values (such as a database's password) still live in the Git host's secrets.",
      );
    }
  }
  if (encryptedFiles.length > 0) {
    notes.push(
      `The app also reads ${listText(encryptedFiles.map((one) => `${one.file} at ${one.mountPath}`))}, which the runner decrypts at deploy time; \`opscrew values\` doesn't change ${encryptedFiles.length === 1 ? "it" : "them"}.`,
    );
  }
  return notes.length === 0 ? undefined : notes.join(" ");
}

/** What `opscrew values list` says of an app a cloud runs, whose values are there; else nothing. */
export function cloudValuesNote(plan: DeployPlan, flags: string): string | undefined {
  const cloud = managedCloudName(plan.target.provider);
  if (cloud === undefined) return undefined;
  return isCloudHost(plan)
    ? `The app's values are in its .env file on the ${cloud} server. OpsCrew doesn't record here which are set: \`opscrew provision${flags}\` takes them from this terminal or .env.`
    : `The app's values are in ${cloud}'s own store: see them in the cloud's console. \`opscrew provision${flags}\` takes a new one from this terminal or .env, and \`opscrew rotate app:<NAME>${flags}\` replaces a secret.`;
}

/**
 * Refuses the change of `names` before any value is asked for or read, and before GitHub is
 * reached: a target whose values don't live in GitHub's secrets, an environment not set up or with
 * no record of its values (on a server), a move or an unfinished rotation, a name that isn't one, a
 * generated name or one OpsCrew fills from the deployment, a new build-time name or a new name of a
 * site, a value a promoted environment doesn't read, `--plain` on a declared name, removing what
 * has no value, and `--redeploy` in a promoted environment. On a server with a bucket at a
 * provider it reads the bucket's key from where provision reads it each run (`services`), never
 * asking for it.
 * @throws OpsCrewError `INVALID_INPUT`, `PHASE_PRECONDITION` or `CREDENTIALS_MISSING` (the key's
 * variables named), saying nothing was changed.
 */
export async function checkValueChange(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: ValueNames,
  services: Pick<ProvisionServices, "askStorageKey" | "objectStorage"> = {},
): Promise<CheckedChange> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const provision = `opscrew provision${flags}`;
  refuseMailServer(
    plan,
    `opscrew values ${names.unset.length > 0 ? "unset" : "set"}`,
    "OpsCrew gives mailcow no values of yours",
    "Change mailcow's settings on its own web page.",
  );

  const unsetting = names.unset.length > 0;
  refuseOnCloud(
    plan,
    `${unsetting ? "unset" : "set"} the app's values with \`opscrew values\``,
    unsetting
      ? `Take the variable out of \`app.env\` in opscrew/plan.yaml, then run \`${provision}\`: the app no longer gets it. Delete a value the cloud still keeps in its own console.`
      : isCloudHost(plan)
        ? `Set the value where provision reads it (this terminal, .env or the file OPSCREW_APP_ENV_FILE names), then run \`${provision}\`: it gives it to the deploy workflow, and the next deploy writes it on the server.`
        : `For a new secret, first list it under \`app.env\` in opscrew/plan.yaml (\`name\`, \`secret: true\`, \`source: user\`) and run \`${provision}\`. Then set the value in this terminal and run \`opscrew rotate app:<NAME>${flags}\`.`,
  );

  const where = elsewhere(plan);
  if (where !== undefined) {
    throw stop(
      `The app's values of ${environment} live ${where}, not in GitHub's secrets, so \`opscrew values\` can't change them.`,
      `Change the value in the file ${isOwnSwarmPlan(plan) ? "OPSCREW_APP_ENV_FILE names" : `provision reads (.env or .env.${environment}, or the file OPSCREW_APP_ENV_FILE names)`}, then run \`${provision}\`.`,
    );
  }
  if (!hasDeployment(plan)) {
    throw stop(
      `The ${environment} environment isn't set up yet, so it has no values to change.`,
      `Run \`${provision}\` first.`,
    );
  }
  requireNoMoveInProgress(plan);
  await requireMovedBack(deps, plan);
  if (plan.move !== undefined) {
    throw stop(
      `A move of ${plan.move.service} between the app's servers is under way, and it rewrites the app's values.`,
      `Run \`${provision}\` to finish it, then change the value.`,
    );
  }
  await assertValuesCurrent(deps);
  const rotation = await readPendingRotation(deps);
  if (rotation !== undefined) {
    throw unfinishedRotation(
      rotation,
      environment,
      flags,
      nothing("and it changes the app's values."),
    );
  }

  const kind: Kind = isServerlessTarget(plan.target) ? "site" : "server";
  const record = await readAppValues(deps);
  if (kind === "server" && record === undefined) {
    throw stop(
      `This computer has no record of the app's values of ${environment}, so it can't store one value without the others.`,
      `Run \`${provision}\` once on this computer, which records them, or bring the record from the computer that ran it with \`opscrew secrets restore${flags}\`.`,
    );
  }
  if ((names.redeploy === true || names.redeployNow === true) && !followsBranch(plan)) {
    const flag = names.redeployNow === true ? "--redeploy-now" : "--redeploy";
    throw refuse(
      `The ${environment} environment deploys the image of the environment it is promoted from, so ${flag} can't start its deploy.`,
      `Leave ${flag} out: the next promotion to ${environment} applies the values.`,
    );
  }
  const read = new Set(deploySecretNamesFor(plan));
  const filled = serviceFilledNames(plan);
  const composeReserved = new Set(composeEnvironmentNames(plan));
  const encryptedEnv = await readEncryptedEnvNames(deps, plan, "Nothing was changed.");
  if (encryptedEnv !== undefined) {
    const reservedInEncrypted = [...composeReserved]
      .filter((name) => encryptedEnv.names.has(name))
      .sort();
    if (reservedInEncrypted.length > 0) {
      throw refuse(
        `Both ${encryptedEnv.file} and OpsCrew's generated compose.yaml define ${listText(reservedInEncrypted)}, so OpsCrew's setting would silently override ${encryptedEnv.file}.`,
        `Remove ${listText(reservedInEncrypted)} from ${encryptedEnv.file} ${removeFromEncrypted(encryptedEnv)}.`,
      );
    }
  }
  for (const name of [...names.set, ...names.unset]) {
    if (!EnvVarNameSchema.safeParse(name).success) {
      throw refuse(
        `${name} isn't a variable name.`,
        "A name has letters, digits and underscores and doesn't start with a digit, such as STRIPE_SECRET_KEY.",
      );
    }
    const variable = variableOf(plan, name);
    // A value the Git host still has of a build secret that moved to the file stops the build.
    const leftover = names.unset.includes(name) && record?.build[name] !== undefined;
    if (
      encryptedEnv?.names.has(name) &&
      readsFromEncryptedFile(plan, variable ?? { name }) &&
      !leftover
    ) {
      throw refuse(
        `${name} comes from ${encryptedEnv.file}, which the runner decrypts at deploy time, so \`opscrew values\` doesn't change it.`,
        `Change it ${ENCRYPTION_TOOLS[encryptedEnv.tool].change(encryptedEnv.file)}, then commit and push the change.`,
      );
    }
    if (variable?.source === "generated") {
      throw refuse(
        `OpsCrew generates ${name}, a random secret it keeps, so it has no value of yours to set.`,
        `To replace it, run \`opscrew rotate app:${name}${flags}\`.`,
      );
    }
    if (variable?.source === "derived" || filled.has(name)) {
      throw refuse(
        `OpsCrew fills ${name} from the deployment (a service's address, the domain or a setting it chose), so it has no value of yours to set.`,
      );
    }
    const setting = names.set.includes(name);
    if (variable === undefined && setting) {
      const why =
        kind === "site"
          ? "the site's deploy workflow reads each of its values by name"
          : isClientExposedEnvName(name)
            ? `${name} goes to the image's build, whose Dockerfile names each such value`
            : undefined;
      if (why !== undefined) {
        throw refuse(
          `${name} is new to the app, and ${why}, so only provision can add it.`,
          `Add \`- { name: ${name}, secret: ${names.plain !== true}, source: user }\` to app.env in opscrew/plan.yaml and put the value in the file provision reads, then run \`${provision}\`.`,
        );
      }
    }
    if (variable !== undefined && setting && names.plain === true) {
      throw refuse(
        `${name} is in the plan already, as a ${variable.secret ? "secret" : "plain"} value; --plain goes only with a name the plan doesn't have yet.`,
        "Leave --plain out, or change secret in opscrew/plan.yaml.",
      );
    }
    if (
      !setting &&
      variable === undefined &&
      record?.app[name] === undefined &&
      record?.build[name] === undefined
    ) {
      throw refuse(`${name} has no value in ${environment}, so there is nothing to remove.`);
    }
    const secret =
      kind === "site"
        ? siteEnvSecret(name)
        : isBuildValue(variable ?? { name })
          ? DEPLOY_SECRETS.buildEnv
          : undefined;
    if (secret !== undefined && !read.has(secret)) {
      throw refuse(
        `The ${environment} environment deploys what the environment it is promoted from builds, which holds ${name}, so its own value would change nothing.`,
        "Change the value in the environment that builds it.",
      );
    }
  }
  // The bucket's key never goes into the record: read it as provision does, never asking.
  const storage =
    kind === "server" && providerBucket(plan) !== undefined
      ? await requireStorageKey(deps, plan, services, {
          command: `opscrew values ${names.set.length > 0 ? "set" : "unset"}${flags}`,
          asks: false,
        })
      : undefined;
  const unsure =
    encryptedEnv?.unread === true
      ? names.set.filter((name) => readsFromEncryptedFile(plan, variableOf(plan, name) ?? { name }))
      : [];
  if (encryptedEnv !== undefined && unsure.length > 0) {
    deps.reporter.warn(
      `${encryptedEnv.file} is encrypted as a whole, so OpsCrew can't tell whether it has ${orText(unsure)}. If it does, the next deploy stops and names ${unsure.length === 1 ? "it" : "them"}: keep each value in one place.`,
    );
  }
  return { names, kind, record, flags, ...(storage === undefined ? {} : { storage }) };
}

/** One secret this change sets (with its value) or deletes. */
export type SecretChange = SecretPlace & { value?: string };

/**
 * The record with the change applied: each changed value where the plan puts it now (the build's
 * or the app's) and nowhere else. A changed variable marked `buildArg` or `buildSecret` since its
 * value was stored, or no longer marked, leaves the side that held it, so {@link serverSecrets}
 * stores that side's secret again without it. Names the change doesn't touch stay where they are
 * until they are set again or the environment is provisioned.
 */
export function changedRecord(
  plan: DeployPlan,
  record: RecordedValues,
  set: Readonly<Record<string, string>>,
  unset: readonly string[],
): RecordedValues {
  const next = { app: { ...record.app }, build: { ...record.build } };
  for (const name of [...unset, ...Object.keys(set)]) {
    delete next.app[name];
    delete next.build[name];
  }
  for (const [name, value] of Object.entries(set)) {
    const variable = variableOf(plan, name) ?? { name };
    (isBuildValue(variable) ? next.build : next.app)[name] = value;
  }
  return next;
}

/** `values` with the bucket's key in its variables, as provision gives the app them. */
export function withBucketKey(
  plan: DeployPlan,
  values: RecordedValues,
  login: StorageLogin | undefined,
): RecordedValues {
  const bucket = providerBucket(plan);
  if (bucket === undefined || login === undefined) return values;
  const keys = Object.fromEntries(
    plan.app.env.flatMap(({ name }) => {
      const value = bucketKeyVariable(plan, name)
        ? storageLoginValue(name, bucket, login)
        : undefined;
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return { ...values, app: { ...values.app, ...keys } };
}

/** The build values of `values` the plan marks `secret` (true) or not. */
function buildPart(plan: DeployPlan, values: Record<string, string>, secret: boolean) {
  return Object.fromEntries(
    Object.entries(values).filter(([name]) => (variableOf(plan, name)?.secret ?? false) === secret),
  );
}

/**
 * The secrets of a server's environment that differ between `before` and `after`, those of its
 * copies on other servers among them: each has an env file of its own there.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer lacks a service's password, which a
 * copy's env file has too.
 */
export async function serverSecrets(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  before: RecordedValues,
  after: RecordedValues,
): Promise<SecretChange[]> {
  const changes: SecretChange[] = [];
  const appEnv = appEnvText(after.app);
  if (appEnv !== appEnvText(before.app)) {
    changes.push({ ...deploySecretPlace(plan, DEPLOY_SECRETS.appEnv), value: appEnv });
    if (hasRemoteAppCopies(plan)) {
      const services = await keptServiceSecrets(deps, plan);
      const copies = (values: RecordedValues) =>
        copyEnvSecrets(plan, { values: { ...values, services } });
      try {
        const old = copies(before);
        for (const [name, value] of Object.entries(copies(after))) {
          if (value !== old[name]) changes.push({ ...deploySecretPlace(plan, name), value });
        }
      } catch {
        throw stop(
          "The app has copies on other servers, and this computer does not have the generated passwords of its services, which are among their settings.",
          "Run the command on the computer that ran `opscrew provision`, or bring its values here with `opscrew secrets restore`.",
        );
      }
    }
  }
  // The token of a bare-metal game's own console (#601): its agent's step reads it from a secret of
  // its own.
  const token = linuxGsmRconToken(plan) ? nativeRconVariable(plan) : undefined;
  if (token !== undefined && after.app[token] !== before.app[token]) {
    changes.push({
      ...deploySecretPlace(plan, GAME_RCON_PASSWORD_SECRET),
      value: after.app[token],
    });
  }
  for (const [name, secret] of [
    [DEPLOY_SECRETS.buildEnv, false],
    [DEPLOY_SECRETS.buildSecrets, true],
  ] as const) {
    const text = buildLinesText(buildPart(plan, after.build, secret));
    if (text === buildLinesText(buildPart(plan, before.build, secret))) continue;
    if (!releasedByUser(plan)) {
      // The build job reads them outside any GitHub environment: repository secrets.
      changes.push({ name: deploySecretName(plan, name), value: text });
    } else if (secret) {
      // A release's build reads the secret ones on the server; the public ones go with each release.
      changes.push({ ...deploySecretPlace(plan, name), value: text });
    }
  }
  return changes;
}

/**
 * The secrets of a server's environment that GitHub may not have with `values`, by the values this
 * computer stored: an earlier change was cut after OpsCrew recorded it and before GitHub had them
 * all. One without a kept date counts, since nothing says that GitHub has it.
 */
async function unsentSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: Pick<GitHubSetup, "owner" | "repo">,
  values: RecordedValues,
  services: ServerSecretsServices,
): Promise<SecretChange[]> {
  const dates = await readSecretDates(deps.paths);
  const all = await serverSecrets(deps, plan, { app: {}, build: {} }, values);
  const there = onServer(all);
  const changed =
    there.length === 0
      ? []
      : await changedOnServer(
          deps,
          plan,
          Object.fromEntries(there.map(({ name, value = "" }) => [name, value])),
          services,
        );
  return all.filter((secret) => {
    if (secret.on === "server") return changed.includes(secret.name);
    const kept = keptSecretDate(dates, github, secret);
    return kept?.sha256 !== sha256Hex(secret.value ?? "");
  });
}

/** Those of `secrets` that are on the app's own server (`environment.secrets: server`, feature 122). */
const onServer = (secrets: readonly SecretChange[]) =>
  secrets.filter((secret) => secret.on === "server");
/** Those at the Git host. */
const atHost = (secrets: readonly SecretChange[]) =>
  secrets.filter((secret) => secret.on !== "server");

/** Has the plan that changes `secrets` on the app's server approved; none for those at the Git host. */
async function approveOnServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  secrets: readonly SecretChange[],
  input: { command: string; services: ServerSecretsServices },
): Promise<ApprovedStoreWrite | undefined> {
  const there = onServer(secrets);
  if (there.length === 0) return undefined;
  const { first } = await approveServerSecrets(deps, plan, {
    values: Object.fromEntries(
      there.flatMap(({ name, value }) => (value === undefined ? [] : [[name, value]])),
    ),
    remove: there.filter(({ value }) => value === undefined).map(({ name }) => name),
    command: input.command,
    phase: "provision",
    services: input.services,
  });
  return first;
}

/** What the approval of a change says of the secrets on the app's server. */
function onServerLines(secrets: readonly SecretChange[]): string[] {
  const there = onServer(secrets);
  if (there.length === 0) return [];
  return [
    "On the app's own server, not at the Git host (names only), by a plan of its own that you approve next, before anything changes:",
    ...there.map(({ name, value }) => `  ${name}${value === undefined ? " (removed)" : ""}`),
  ];
}

/** What the change leaves alone. */
const untouched = (secrets: readonly SecretChange[]): string =>
  onServer(secrets).length === 0
    ? "No infrastructure, Cloudflare, DNS or server change."
    : "No infrastructure, Cloudflare or DNS change.";

/** `in <the Git host>`, or `on its server` for a change that stores nothing there. */
const changedIn = (secrets: readonly SecretChange[], host: string): string =>
  secrets.length > 0 && atHost(secrets).length === 0 ? "on its server" : `in ${host}`;

/** A site's secrets: one repository secret per variable, set or deleted. */
function siteSecrets(
  plan: DeployPlan,
  set: Readonly<Record<string, string>>,
  unset: readonly string[],
): SecretChange[] {
  const place = (name: string) => deploySecretName(plan, siteEnvSecret(name));
  return [
    ...Object.entries(set).map(([name, value]) => ({ name: place(name), value })),
    ...unset.map((name) => ({ name: place(name) })),
  ];
}

/** The plan's `app.env` with the removed names out and the new names in (`source: user`). */
export function changedPlan(plan: DeployPlan, names: ValueNames): DeployPlan {
  const added = names.set
    .filter((name) => variableOf(plan, name) === undefined)
    .map((name) => ({ name, secret: names.plain !== true, source: "user" as const }));
  const env = [
    ...plan.app.env.filter((variable) => !names.unset.includes(variable.name)),
    ...added,
  ];
  return { ...plan, app: { ...plan.app, env } };
}

/**
 * Refuses `--redeploy` when its values-only rollout would deploy another release than the server
 * runs: the workflow takes the image `opscrew-<env>` names.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
async function requireLabelledRelease(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: { owner: string; repo: string; api: Pick<GitHubSetup["api"], "taggedDigest"> },
  services: Pick<ProvisionServices, "remote">,
): Promise<void> {
  if (!(await mayGoBack(deps.paths, plan))) return;
  const { environment } = deps.paths;
  const { owner, repo, api } = github;
  const label = await api.taggedDigest(
    owner,
    ghcrPackage(repo, plan.app.key),
    `opscrew-${environment}`,
    ghcrReadCredential(deps, owner),
  );
  // Without a label the workflow builds the branch's latest commit.
  if (label === undefined) return;
  const release = await runningRelease(deps, plan, services, {
    label,
    repository: ghcrImageFor(`${owner}/${repo}`, plan.app.key),
  });
  if (release.state === "labelled") return;
  throw stop(
    `${releaseText(environment, label, release)}. --redeploy would roll out the values with ${label}, the image the label opscrew-${environment} names, so OpsCrew doesn't start it.`,
    "Leave --redeploy out: the next deploy applies the values, for example the one of a fixed release.",
  );
}

/** What {@link changeAppValues} did. */
export interface ChangedValues {
  /** The plan, with `app.env` changed when names were added or removed. */
  plan: DeployPlan;
  /** True when `opscrew/plan.yaml` changed, for the deploy pull request. */
  planChanged: boolean;
  /** The deploy run `--redeploy` or `--redeploy-now` started. */
  runUrl?: string;
  /** True when `--redeploy` waited for a pull/merge request instead of deploying immediately. */
  waitingForPr?: boolean;
  /** True when the environment already had these values and nothing changed. */
  unchanged?: boolean;
}

/** What the approval says before the secrets' names, as provision's secret step says it. */
const SEALED = "(names only; values are encrypted on this computer before upload and never shown)";

/**
 * Changes the environment's app values: `values`, one for each name `checked` sets (from
 * {@link checkValueChange}), are registered with the redactor first, and a multi-line build value
 * is refused. After one `github-secrets` approval naming the secrets, the variables and the plan's
 * change, it stores the secrets that changed (a server's app env file and build values, or a
 * site's one secret per variable) and deletes a site's removed ones, each audited by name; then the
 * record and the plan. With `redeploy` it starts the deploy workflow on its branch, otherwise it
 * says the next deploy applies them. On a server, unless a set or removed name is a build value,
 * the start asks for the values-only rollout (`values_only`), and again without it when GitHub
 * refuses the input of an older workflow. That rollout deploys the image `opscrew-<env>` names, so
 * it is refused first while the server's crash-loop rollback went back from that one, or nobody can
 * tell (#557). A refusal changes nothing.
 * @throws OpsCrewError `INVALID_INPUT` for a multi-line build value, `APPROVAL_REFUSED`.
 */
export async function changeAppValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  checked: CheckedChange,
  values: Readonly<Record<string, string>>,
  github: Pick<GitHubSetup, "owner" | "repo" | "defaultBranch"> & {
    api: Pick<
      GitHubSetup["api"],
      | "setActionsSecret"
      | "setEnvironmentSecret"
      | "deleteActionsSecret"
      | "deleteEnvironmentSecret"
      | "dispatchWorkflow"
      | "taggedDigest"
    > &
      DatedRepository["api"];
  },
  services: Pick<ServerSecretsServices, "remote" | "host"> & {
    decision?: RedeployDecision;
    deferNextStepNote?: boolean;
  } = {},
): Promise<ChangedValues> {
  for (const value of Object.values(values)) deps.redactor.addLiteral(value, "app-env");
  const { names, kind, record, flags } = checked;
  if ([...names.set].sort().join() !== Object.keys(values).sort().join()) {
    throw new Error("changeAppValues needs one value for each name checkValueChange checked.");
  }
  for (const [name, value] of Object.entries(values)) {
    if (isBuildValue(variableOf(plan, name) ?? { name }) && /[\r\n]/.test(value)) {
      throw refuse(`${name} is a build value and must be a single line.`);
    }
  }
  const { environment } = deps.paths;
  const repository = `${github.owner}/${github.repo}`;
  const next = record === undefined ? undefined : changedRecord(plan, record, values, names.unset);
  const after = next === undefined ? undefined : withBucketKey(plan, next, checked.storage);
  let secrets =
    kind === "site" || after === undefined
      ? siteSecrets(plan, values, names.unset)
      : await serverSecrets(
          deps,
          plan,
          withBucketKey(plan, record as RecordedValues, checked.storage),
          after,
        );
  if (secrets.length === 0 && after !== undefined)
    secrets = await unsentSecrets(deps, plan, github, after, services);
  const nextPlan = changedPlan(plan, names);
  const added = nextPlan.app.env.filter((v) => variableOf(plan, v.name) === undefined);
  const removed = plan.app.env.filter((v) => names.unset.includes(v.name));
  const planChanged = added.length > 0 || removed.length > 0;
  if (secrets.length === 0 && !planChanged) {
    deps.reporter.info(
      `The ${environment} environment has these values already; nothing was changed.`,
    );
    return { plan, planChanged: false, unchanged: true };
  }
  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const branch = workflowBranch(plan, github.defaultBranch);
  const planPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const decision =
    services.decision ??
    decideRedeploy({
      plan,
      redeploy: names.redeploy === true,
      redeployNow: names.redeployNow === true,
      planWillChange: planChanged,
      copyWillChange: false,
      planPath,
      copyPath: copyPath(deps.paths),
      openPrs: [],
      workflowPaths: undefined,
    });
  // A server's workflow rolls out values with the running image unless the image reads one.
  const valuesOnly =
    kind === "server" &&
    ![...names.set, ...names.unset].some((name) =>
      isBuildValue(variableOf(plan, name) ?? { name }),
    );
  // FR-12109: check crash-loop rollback only when actually starting a values-only deploy now.
  if (valuesOnly && decision.mode === "deploy-now") {
    await requireLabelledRelease(deps, plan, github, services);
  }
  await requireNewestValues(deps, plan, github, {
    again: `opscrew values set${flags}`,
    // On a server the secret holds the other values too, from this computer's record.
    sets: [...names.set, ...names.unset],
    writes: secrets,
  });
  if (secretsOnServer(plan)) {
    await requireNewestStore(deps, plan, {
      again: `opscrew values set${flags}`,
      sets: [...names.set, ...names.unset],
      services,
    });
  }
  const deploys = valuesOnly
    ? "rolls out the new values with the image the server runs, or builds a new one if the code changed since"
    : "deploys the app with them";
  const setNames = [...names.set].sort();
  const stored = atHost(secrets).filter((secret) => secret.value !== undefined);
  const deleted = atHost(secrets).filter((secret) => secret.value === undefined);
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: `Change the app's values of ${environment} ${changedIn(secrets, `GitHub Actions for ${repository}`)}`,
    details: [
      ...(setNames.length > 0 ? [`Set: ${listText(setNames)}.`] : []),
      ...(names.unset.length > 0 ? [`Removed: ${listText([...names.unset].sort())}.`] : []),
      ...(stored.length > 0
        ? [`Secrets ${SEALED}:`, ...stored.map((s) => `  ${placeText(s)}`)]
        : []),
      ...(deleted.length > 0
        ? ["Deleted (names only):", ...deleted.map((s) => `  ${placeText(s)}`)]
        : []),
      ...onServerLines(secrets),
      ...(added.length > 0
        ? [
            `opscrew/plan.yaml lists ${listText(added.map((v) => `${v.name} (${v.secret ? "secret" : "plain"})`))} among the app's values from now on.`,
          ]
        : []),
      ...(removed.length > 0
        ? [`opscrew/plan.yaml no longer lists ${listText(removed.map((v) => v.name))}.`]
        : []),
      ...redeployApprovalLines({
        plan,
        branch,
        environment,
        noun: "pull request",
        workflowLabel: workflowFile,
        deploys,
        decision,
        unsetNames: names.unset,
        planPath,
        flags,
      }),
      untouched(secrets),
    ].join("\n"),
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      nothing(`The app's values of ${environment} were not changed.`),
      { hint: "Run the command again when you are ready." },
    );
  }
  const store = await approveOnServer(deps, plan, secrets, {
    command: `opscrew values set${flags}`,
    services,
  });
  // The record first: were it cut after GitHub got them, the next provision would undo the change.
  if (next !== undefined) await writeAppValues(deps, plan, next);
  await store?.write();
  const at = { api: github.api, owner: github.owner, repo: github.repo };
  for (const secret of atHost(secrets)) {
    const place: SecretPlace =
      secret.environment === undefined
        ? { name: secret.name }
        : { name: secret.name, environment: secret.environment };
    if (secret.value === undefined) await deleteSecretAt(deps, at, place);
    else await setSecretAt(deps, at, place, secret.value);
  }
  if (planChanged) await writePlanIfChanged(deps, nextPlan);
  deps.reporter.success(storedWords(setNames, names.unset, environment));
  if (decision.mode !== "deploy-now") {
    if (services.deferNextStepNote !== true) {
      const note = valuesNextStepNote({
        plan: nextPlan,
        branch,
        flags,
        environment,
        noun: "pull request",
        decision,
        planChanged,
        copyChanged: false,
        planPath,
        copyPath: copyPath(deps.paths),
      });
      for (const line of note.lines) deps.reporter.info(line);
    }
    return {
      plan: nextPlan,
      planChanged,
      ...(decision.mode === "wait-for-pr" ? { waitingForPr: true } : {}),
    };
  }
  deps.reporter.step(`Starting ${workflowFile} on ${branch}, which ${deploys}`);
  const dispatch = (inputs: Record<string, string>) =>
    startWorkflow(
      deps,
      nextPlan,
      github.api,
      github.owner,
      github.repo,
      workflowFile,
      branch,
      inputs,
      async () => {
        await deps.audit.append({
          kind: "provider-call",
          actor: "opscrew",
          action: "dispatch workflow",
          target: repository,
          detail: `${workflowFile} on ${branch}: the deploy of the app's changed values`,
        });
      },
    );
  const start = () =>
    valuesOnly
      ? dispatch({ [VALUES_ONLY_INPUT]: "true" }).catch(async (error: unknown) => {
          // GitHub's 422 for a workflow written before the values-only rollout (FR-7714).
          if (!(error instanceof OpsCrewError && /Unexpected inputs/.test(error.message))) {
            throw error;
          }
          deps.reporter.info(
            `${workflowFile} on ${branch} is older than this OpsCrew and can't roll out values with the running image, so this run builds a new image. Run \`opscrew provision${flags}\`, which updates the workflow.`,
          );
          return dispatch({});
        })
      : dispatch({});
  const run = await afterValuesStored(
    {
      names: [...setNames, ...names.unset],
      environment,
      next: `Start ${workflowFile} on ${branch} at GitHub (Actions, "Run workflow") to deploy with them, or wait for the next deploy.`,
    },
    start,
  );
  deps.reporter.success(`Started the deploy of ${environment}: ${run.url}`);
  return { plan: nextPlan, planChanged, runUrl: run.url };
}

/**
 * Same as {@link changeAppValues} for non-GitHub git platforms (#126 C2):
 * writes/deletes secrets directly through `setup.client` (GitLab masked, hidden, protected, raw
 * CI/CD variables after turning off pipeline variables; Forgejo/Gitea repository Actions secrets
 * API; Azure DevOps the environment's variable group, limited to its pipeline as provision does;
 * Bitbucket secured variables of the deployment environment) instead of sealing them into GitHub's `report.json` `secrets[]`.
 */
export async function changePlatformAppValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  checked: CheckedChange,
  values: Readonly<Record<string, string>>,
  setup: Pick<GitPlatformSetup, "platform" | "remote" | "client" | "defaultBranch">,
  options: Pick<ServerSecretsServices, "remote" | "host"> & {
    decision?: RedeployDecision;
    deferNextStepNote?: boolean;
  } = {},
): Promise<ChangedValues> {
  for (const value of Object.values(values)) deps.redactor.addLiteral(value, "app-env");
  const { names, kind, record, flags } = checked;
  if ([...names.set].sort().join() !== Object.keys(values).sort().join()) {
    throw new Error(
      "changePlatformAppValues needs one value for each name checkValueChange checked.",
    );
  }
  for (const [name, value] of Object.entries(values)) {
    if (isBuildValue(variableOf(plan, name) ?? { name }) && /[\r\n]/.test(value)) {
      throw refuse(`${name} is a build value and must be a single line.`);
    }
  }
  const { environment } = deps.paths;
  const repository = setup.remote.fullPath;
  const next = record === undefined ? undefined : changedRecord(plan, record, values, names.unset);
  const secrets =
    kind === "site"
      ? siteSecrets(plan, values, names.unset)
      : await serverSecrets(
          deps,
          plan,
          withBucketKey(plan, record as RecordedValues, checked.storage),
          withBucketKey(plan, next as RecordedValues, checked.storage),
        );
  const nextPlan = changedPlan(plan, names);
  const added = nextPlan.app.env.filter((v) => variableOf(plan, v.name) === undefined);
  const removed = plan.app.env.filter((v) => names.unset.includes(v.name));
  const planChanged = added.length > 0 || removed.length > 0;
  if (secrets.length === 0 && !planChanged) {
    deps.reporter.info(
      `The ${environment} environment has these values already; nothing was changed.`,
    );
    return { plan, planChanged: false, unchanged: true };
  }
  // The secret holds the app's other values too, from this computer's record (#580).
  if (secretsOnServer(plan)) {
    await requireNewestStore(deps, plan, {
      again: `opscrew values set${flags}`,
      sets: [...names.set, ...names.unset],
      services: options,
    });
  } else if (kind !== "site") {
    await requireKnownValues(deps, plan, {
      again: `opscrew values set${flags}`,
      host: setup.platform.displayName,
      sets: [...names.set, ...names.unset],
      writes: secrets.map(({ name }) => name),
      there: () => appSetUp(plan, { gitPlatform: setup }),
    });
  }
  const branch = workflowBranch(plan, setup.defaultBranch);
  const planPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const decision =
    options.decision ??
    decideRedeploy({
      plan,
      redeploy: names.redeploy === true,
      redeployNow: names.redeployNow === true,
      planWillChange: planChanged,
      copyWillChange: false,
      planPath,
      copyPath: copyPath(deps.paths),
      openPrs: [],
      workflowPaths: undefined,
    });
  const capability = await setup.client.environmentCapability(setup.remote, { branch });
  const envScope = capability.available ? platformSecretsScope(plan) : undefined;
  const wording = gitPlatformWording(setup.platform);
  // Where OpsCrew registers the pipeline (Azure DevOps): only it may use the secrets.
  const pipeline =
    setup.client.ensurePipeline === undefined || envScope === undefined
      ? undefined
      : { workflowFile: plan.cicd.workflowPath, environment: envScope, branch: plan.cicd.branch };
  const access =
    pipeline === undefined
      ? undefined
      : wording.pipelineAccess?.({ remote: setup.remote, ...pipeline });
  const secretsNotice =
    envScope === undefined
      ? undefined
      : wording.secretsNotice?.({ environment: envScope, branch: plan.cicd.branch });
  const setNames = [...names.set].sort();
  const stored = atHost(secrets).filter((secret) => secret.value !== undefined);
  const deleted = atHost(secrets).filter((secret) => secret.value === undefined);
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: `Change the app's values of ${environment} ${changedIn(secrets, `${setup.platform.displayName} ${setup.platform.texts.pipelineNoun} for ${repository}`)}`,
    details: [
      ...(setNames.length > 0 ? [`Set: ${listText(setNames)}.`] : []),
      ...(names.unset.length > 0 ? [`Removed: ${listText([...names.unset].sort())}.`] : []),
      ...(stored.length > 0
        ? [
            `Secrets${envScope ? ` in environment ${envScope}` : ""} (names only; values are never shown):`,
            ...stored.map((s) => `  ${s.name}`),
          ]
        : []),
      ...(deleted.length > 0
        ? ["Deleted (names only):", ...deleted.map((s) => `  ${s.name}`)]
        : []),
      ...onServerLines(secrets),
      ...(stored.length > 0 && secretsNotice !== undefined ? [secretsNotice] : []),
      ...(stored.length > 0 && access !== undefined ? [access] : []),
      ...(stored.length > 0 && setup.client.restrictPipelineVariables !== undefined
        ? [
            `Turns off pipeline variables in the project holding ${repository} before storing secrets.`,
          ]
        : []),
      ...(added.length > 0
        ? [
            `opscrew/plan.yaml lists ${listText(added.map((v) => `${v.name} (${v.secret ? "secret" : "plain"})`))} among the app's values from now on.`,
          ]
        : []),
      ...(removed.length > 0
        ? [`opscrew/plan.yaml no longer lists ${listText(removed.map((v) => v.name))}.`]
        : []),
      ...redeployApprovalLines({
        plan,
        branch,
        environment,
        noun: setup.platform.texts.changeRequestNoun,
        workflowLabel: plan.cicd.workflowPath,
        deploys: "deploys the app with them",
        decision,
        unsetNames: names.unset,
        planPath,
        flags,
      }),
      untouched(secrets),
    ].join("\n"),
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      nothing(`The app's values of ${environment} were not changed.`),
      { hint: "Run the command again when you are ready." },
    );
  }
  const store = await approveOnServer(deps, plan, secrets, {
    command: `opscrew values set${flags}`,
    services: options,
  });
  if (stored.length > 0 && setup.client.restrictPipelineVariables !== undefined) {
    await setup.client.restrictPipelineVariables(setup.remote);
  }
  if (stored.length > 0 && pipeline !== undefined) {
    await setup.client.ensurePipeline?.(setup.remote, pipeline);
  } else if (stored.length > 0 && envScope !== undefined) {
    await setup.client.ensureEnvironment(setup.remote, envScope);
  }
  const branchProtected = capability.branchProtected;
  const protect = branchProtected === true;
  await store?.write();
  for (const secret of atHost(secrets)) {
    if (secret.value === undefined) {
      await setup.client.deleteSecret(setup.remote, secret.name, {
        ...(envScope !== undefined ? { environment: envScope } : {}),
      });
      await deps.audit.append({
        kind: "secret-set",
        actor: "opscrew",
        action: "delete",
        target: repository,
        decision: "approved",
        detail: envScope ? `${secret.name} (${envScope})` : secret.name,
      });
    } else {
      const setResult = await setup.client.setSecret(setup.remote, secret.name, secret.value, {
        ...(envScope !== undefined ? { environment: envScope } : {}),
        ...(branchProtected !== undefined ? { protected: protect } : {}),
      });
      warnIfUnmaskedSecret(deps.reporter, setup.platform.displayName, secret.name, setResult);
      await deps.audit.append({
        kind: "secret-set",
        actor: "opscrew",
        action: "set",
        target: repository,
        decision: "approved",
        detail: envScope ? `${secret.name} (${envScope})` : secret.name,
      });
    }
  }
  if (stored.length > 0 && branchProtected === false) {
    deps.reporter.info(
      `Branch ${branch} is not protected on ${setup.platform.displayName}, so the updated variables were stored unprotected so pipelines on that branch can read them.`,
    );
  }
  if (next !== undefined) await writeAppValues(deps, plan, next);
  if (planChanged) await writePlanIfChanged(deps, nextPlan);
  deps.reporter.success(storedWords(setNames, names.unset, environment));
  if (decision.mode !== "deploy-now") {
    if (options.deferNextStepNote !== true) {
      const note = valuesNextStepNote({
        plan: nextPlan,
        branch,
        flags,
        environment,
        noun: setup.platform.texts.changeRequestNoun,
        decision,
        planChanged,
        copyChanged: false,
        planPath,
        copyPath: copyPath(deps.paths),
      });
      for (const line of note.lines) deps.reporter.info(line);
    }
    return {
      plan: nextPlan,
      planChanged,
      ...(decision.mode === "wait-for-pr" ? { waitingForPr: true } : {}),
    };
  }
  deps.reporter.step(
    `Starting ${plan.cicd.workflowPath} on ${branch}, which deploys the app with them`,
  );
  const run = await afterValuesStored(
    {
      names: [...setNames, ...names.unset],
      environment,
      next: `Start ${plan.cicd.workflowPath} on ${branch} at ${setup.platform.displayName} to deploy with them, or wait for the next deploy.`,
    },
    () =>
      startPipeline(deps, nextPlan, setup.client, setup.remote, {
        ref: branch,
        workflowFile: plan.cicd.workflowPath,
      }),
  );
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "trigger pipeline",
    target: repository,
    detail: `${plan.cicd.workflowPath} on ${branch}: the deploy of the app's changed values`,
  });
  if (run !== undefined) {
    deps.reporter.success(`Started the deploy of ${environment}: ${run.url}`);
  }
  return { plan: nextPlan, planChanged, ...(run !== undefined ? { runUrl: run.url } : {}) };
}

export { isBuildValue } from "@opscrew/iac-templates";
export { type RecordedValues, readAppValues } from "./record";
export {
  decideRedeploy,
  type InspectedPullRequest,
  inspectOpenPullRequests,
  type NextStepNote,
  type NextStepNoteInput,
  type RedeployDecision,
  type RedeployMode,
  type RedeployReason,
  readWorkflowPushPaths,
  redeployApprovalLines,
  valuesNextStepNote,
  willMergeTriggerDeploy,
} from "./redeploy";
export { afterValuesStored, retryAfterValues } from "./stored";

/** One line of `opscrew values list`: name, secret flag, source, optional set state and plain value. */
export interface AppValueRow {
  name: string;
  secret: boolean;
  source: "user" | "generated" | "derived";
  /** True when present in the environment's local value record; false when absent; omitted when unknown. */
  set?: boolean;
  /**
   * Recorded value, populated ONLY when `secret` is false, `source` is `"user"`, and `set` is
   * true. Never populated for secrets or derived/generated values (such as `APP_URL`, `DB_HOST`,
   * or server addresses).
   */
  value?: string;
  /** Encrypted dotenv file that provides this variable at deploy time (FR-11610); never holds a value. */
  encryptedFile?: string;
}

/**
 * Escapes line breaks, tabs, and ASCII control characters (including ANSI escape sequences) in a
 * non-secret plain value so it renders safely on a single terminal or chat line.
 */
export function formatPlainAppValue(value: string): string {
  return value
    .replace(/\r\n?/g, "\\n")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\p{Cc}/gu, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * The app's values of `plan` by name: each variable of `app.env`, and each value OpsCrew fills from
 * a running service it doesn't list (`serviceFilledNames`), as derived. Sorted by name. When
 * `record` is given, reports whether each variable is set in the environment's local record and
 * includes the recorded value ONLY for user-sourced non-secret (`secret: false`, `source: "user"`)
 * variables; secret, generated, and derived values are never returned.
 */
export function appValueRows(
  plan: DeployPlan,
  record?: RecordedValues,
  encryptedEnv?: EncryptedEnvNames,
): AppValueRow[] {
  const recordedValue = (name: string): string | undefined => {
    if (record === undefined) return undefined;
    if (Object.hasOwn(record.app, name)) return record.app[name];
    if (Object.hasOwn(record.build, name)) return record.build[name];
    return undefined;
  };
  const enrich = (base: {
    name: string;
    secret: boolean;
    source: "user" | "generated" | "derived";
  }): AppValueRow => {
    const variable = variableOf(plan, base.name);
    if (
      encryptedEnv !== undefined &&
      base.source === "user" &&
      readsFromEncryptedFile(plan, variable ?? { name: base.name }) &&
      encryptedEnv.names.has(base.name)
    ) {
      return { ...base, set: true, encryptedFile: encryptedEnv.file };
    }
    if (record === undefined || bucketKeyVariable(plan, base.name)) return base;
    const raw = recordedValue(base.name);
    const isSet = raw !== undefined;
    return {
      ...base,
      set: isSet,
      ...(!base.secret && base.source === "user" && isSet ? { value: raw } : {}),
    };
  };
  const rows: AppValueRow[] = plan.app.env.map(({ name, secret, source }) =>
    enrich({ name, secret, source }),
  );
  const publicMapped = publicServiceVariableNames(plan);
  for (const name of serviceFilledNames(plan)) {
    if (variableOf(plan, name) !== undefined) continue;
    const storage = storageVariableKind(name);
    rows.push(
      enrich({
        name,
        secret:
          storage === undefined
            ? !(publicSplitSetting(name) || publicMapped.has(name))
            : storage === "key",
        source: "derived",
      }),
    );
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Non-empty recorded values for every variable `plan` treats as secret (`secret: true`), used to
 * seed a per-call redactor so a recorded secret can never leak through a plain variable or slip
 * past secret-shaped checks.
 */
export function recordedSecretValues(plan: DeployPlan, record?: RecordedValues): string[] {
  if (record === undefined) return [];
  const secrets: string[] = [];
  for (const row of appValueRows(plan)) {
    if (!row.secret) continue;
    const val = Object.hasOwn(record.app, row.name)
      ? record.app[row.name]
      : Object.hasOwn(record.build, row.name)
        ? record.build[row.name]
        : undefined;
    if (val !== undefined && val !== "") secrets.push(val);
  }
  return secrets;
}
