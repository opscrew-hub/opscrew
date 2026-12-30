/**
 * `opscrew rotate app…` for an app on AWS, Azure or Google Cloud (issue #531): the new values, read
 * from this terminal's environment or, for one OpsCrew generates, made here, replace the app's
 * secrets in the cloud's own store once their plan's hash is approved. OpsCrew keeps no old one, so
 * there is no undo. The app reads them from its next deploy on.
 */
import { posix } from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { PREVIOUS_VALUES, usesSharedOriginHeader } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoMoveInProgress } from "../provision/guard";
import { recordManagedValues } from "../provision/managed-values";
import { changeGenerated } from "../shared/app-secrets";
import { storageKeyVariables } from "../shared/cloud-bucket";
import type { DispatchRepository } from "../shared/deploy-run";
import {
  isCloudHost,
  managedCloudName,
  managedDeployed,
  noManagedState,
  notOnManagedCloud,
  refuseOnCloud,
} from "../shared/managed-cloud";
import { requireOwnPlace } from "../shared/managed-place";
import type { DatedRepository } from "../shared/secret-dates";
import { isAppName } from "./app-values";
import { forgetCloudCandidates, newCloudValue } from "./cloud-candidates";
import { CLOUD_DATABASE, rotateCloudDatabase, rotateHostDatabase } from "./cloud-database";
import { CLOUD_EMAIL, managedEmailOf, noManagedEmail, rotateCloudEmail } from "./cloud-email";
import { CLOUD_STORAGE, noStorageKey, rotateCloudStorageKey } from "./cloud-storage";

export interface CloudRotationOptions {
  /** `--undo` and `--drop-previous`, refused: no old value is kept. */
  undo?: boolean;
  dropPrevious?: boolean;
  /** Reads the infrastructure's outputs, such as the Key Vault's address (a fake in tests). */
  engine?: IacEngine;
  /**
   * The app's repository: for `storage`, which deploys the new key before it deletes the old one, and
   * for the `database` of an app on a host, whose deploys take its login from there.
   */
  github?: () => Promise<DispatchRepository & DatedRepository>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A finished rotation: the hash it was approved by, the variables and what to do next. Without
 * variables nothing changed at the cloud yet: `next` does.
 */
export interface CloudRotation {
  hash?: string;
  names: string[];
  /** Optional plain-English summary printed when `names` is empty (e.g. `ses-api` auto-rotation). */
  summary?: string;
  next: string;
}

/** The secret variables whose values the user gives or OpsCrew generates, not an address of its. */
const secretsOf = (plan: Pick<DeployPlan, "app">) =>
  plan.app.env
    .filter((variable) => variable.secret && variable.source !== "derived")
    .map((variable) => variable.name);

const generates = (plan: Pick<DeployPlan, "app">, name: string) =>
  plan.app.env.some((variable) => variable.name === name && variable.source === "generated");

/** A key that data may be encrypted with: a new one can't read it, so `app` leaves it as it is. */
const encryptsData = (name: string) => Object.hasOwn(PREVIOUS_VALUES, name);

/** The variables `names` (`app`, `app:<NAME>`) take. */
function chosen(plan: DeployPlan, names: readonly string[], cloud: string, flags: string) {
  const known = secretsOf(plan);
  const others = names.filter((name) => !isAppName(name));
  const variables = names
    .filter(isAppName)
    .flatMap((name) =>
      name === "app" ? known.filter((one) => !encryptsData(one)) : name.slice("app:".length),
    );
  const wrong = [...others, ...variables.filter((name) => !known.includes(name))];
  if (wrong.length > 0 || variables.length === 0) {
    const what =
      wrong.length === 0
        ? `${plan.app.name} has no secret variable in its plan`
        : `${listText(wrong)} ${wrong.length === 1 ? "is" : "are"} not among the secrets of ${plan.app.name}`;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${what}, and on ${cloud} OpsCrew rotates only those. Nothing was changed.`,
      {
        hint:
          known.length === 0
            ? `List the app's secret under \`app.env\` in opscrew/plan.yaml (\`name\`, \`secret: true\`, \`source: user\`) and run \`opscrew provision${flags}\`, then this command again.`
            : `Run \`opscrew rotate app:<NAME>${flags}\` with one of ${listText(known)}. \`opscrew rotate ${CLOUD_DATABASE}${flags}\` gives the app's database a new password.`,
      },
    );
  }
  return [...new Set(variables)];
}

/**
 * Replaces the app's secrets `names` at its cloud with this terminal's values.
 * @throws OpsCrewError `INVALID_INPUT`, `PHASE_PRECONDITION` for the refusals, `CREDENTIALS_INVALID`
 * and `APPROVAL_REFUSED`; then nothing changed.
 */
export async function rotateCloudAppSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: CloudRotationOptions = {},
): Promise<CloudRotation> {
  const { root, environment, app } = deps.paths;
  // The old side has its own values, which an abort goes back to.
  requireNoMoveInProgress(plan);
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const flags = await commandFlags(root, environment, app);
  const database = names.length === 1 && names[0] === CLOUD_DATABASE;
  const storage = names.length === 1 && names[0] === CLOUD_STORAGE;
  const email = names.length === 1 && names[0] === CLOUD_EMAIL;
  const keepsOld = options.undo !== true && options.dropPrevious !== true;
  if (storage && storageKeyVariables(plan) === undefined) throw noStorageKey(plan, cloud, flags);
  if (email && managedEmailOf(plan) === undefined) throw noManagedEmail(plan, cloud, flags);
  if (email && managedEmailOf(plan)?.autoRotates === true && keepsOld) {
    return rotateCloudEmail(deps, plan, { ...options, flags });
  }
  if (isCloudHost(plan) && database && keepsOld) {
    const { engine, github } = options;
    await requireOwnPlace(deps, plan, { command: `rotate ${CLOUD_DATABASE}` });
    await cloudOfPlan(plan).requireStoreInUse(deps, plan);
    return rotateHostDatabase(deps, plan, {
      flags,
      ...(engine === undefined ? {} : { engine }),
      ...(github === undefined ? {} : { github }),
    });
  }
  if (isCloudHost(plan) && email) {
    throw notOnManagedCloud(
      plan,
      "rotate Amazon SES SMTP credentials on an EC2 + Compose server",
      `EC2 + Compose reads SMTP_USER and SMTP_PASS from the GitHub deploy secret OPSCREW_APP_ENV rather than SSM or Secrets Manager, so OpsCrew won't delete the live key out from under the server. To rotate: switch to IAM-role sending (\`opscrew design --set email.service=ses-api${flags}\`, zero static keys), or delete the old key on the SES SMTP IAM user in AWS IAM and run \`opscrew provision${flags}\` followed by a deploy to issue and store a fresh key.`,
    );
  }
  if (isCloudHost(plan)) {
    throw notOnManagedCloud(
      plan,
      "rotate the app's secrets of an EC2 server",
      `Set the new value where you ran provision (your terminal or .env), then run \`opscrew provision${flags}\`: it gives it to the deploy workflow, and the next deploy writes it on the server.`,
    );
  }
  if (!keepsOld) {
    throw notOnManagedCloud(
      plan,
      `${options.undo === true ? "undo a rotation" : "drop previous values"}, as it keeps no old value of a secret,`,
      `To go back, set the variable to its old value in this terminal and run \`opscrew rotate app:<NAME>${flags}\`.`,
    );
  }
  const variables = database || storage || email ? [] : chosen(plan, names, cloud, flags);
  if (!(await managedDeployed(deps.paths, plan))) {
    throw await noManagedState(deps, plan, "OpsCrew can't tell whether the secrets exist there");
  }
  await requireOwnPlace(deps, plan, { command: `rotate ${names.join(" ")}` });
  await cloudOfPlan(plan).requireStoreInUse(deps, plan);
  if (database) {
    const { engine } = options;
    return rotateCloudDatabase(deps, plan, { flags, ...(engine === undefined ? {} : { engine }) });
  }
  if (storage) return rotateCloudStorageKey(deps, plan, { ...options, flags });
  if (email) return rotateCloudEmail(deps, plan, { ...options, flags });
  const given = (name: string) => deps.env[name] ?? "";
  const missing = variables.filter((name) => given(name) === "" && !generates(plan, name));
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(missing)} ${missing.length === 1 ? "has" : "have"} no value in this terminal, and OpsCrew makes no value up for a secret you gave it. Nothing was changed.`,
      {
        hint: `Set ${missing.length === 1 ? "it to its" : "each to its"} new value as an environment variable here, then run the command again.`,
      },
    );
  }
  const values: { name: string; value: string }[] = [];
  for (const name of variables) {
    values.push({ name, value: given(name) || (await newCloudValue(deps, name)) });
  }
  for (const name of variables.filter(encryptsData)) {
    deps.reporter.warn(
      `What the app encrypted with the ${name} it has now (sessions, cookies, encrypted columns) can't be read with a new one.`,
    );
  }
  const { engine } = options;
  const rotated = await cloudOfPlan(plan).rotateSecrets(deps, {
    plan,
    secrets: values,
    ...(engine === undefined ? {} : { engine }),
  });
  // What the next provision compares with, so that it never writes an old value back.
  const generated = values.filter(({ name }) => generates(plan, name));
  if (generated.length > 0) {
    await changeGenerated(deps, (kept) => ({
      ...kept,
      env: { ...kept.env, ...Object.fromEntries(generated.map((one) => [one.name, one.value])) },
    }));
  }
  await recordManagedValues(deps, plan, values);
  await forgetCloudCandidates(deps, variables);
  const workflow = posix.basename(plan.cicd.workflowPath);
  const note =
    " `opscrew provision` also writes the values set in its terminal, so don't leave an old one there.";
  return {
    hash: rotated.planHash,
    names: variables,
    next: `run the ${workflow} workflow in GitHub (or push to ${plan.cicd.branch}): the app reads the new ${variables.length === 1 ? "value" : "values"} when a deploy starts it again.${note}`,
  };
}

/**
 * Stops `opscrew rotate` of a credential OpsCrew doesn't rotate where a cloud runs the app: `kind`
 * as the command sorts `names`. The app's secrets, the user's tokens, the recovery key and an EC2
 * server's token for CloudFront go on.
 */
export function refuseCloudRotation(
  plan: DeployPlan,
  kind: string,
  names: readonly string[],
  flags: string,
): void {
  if (["services", "token", "recovery-key"].includes(kind)) return;
  // CloudFront's token in front of an EC2 server (`rotateEdgeOriginToken`).
  if (kind === "edge-origin-token" && usesSharedOriginHeader(plan)) return;
  refuseOnCloud(
    plan,
    `rotate ${listText(names)}`,
    isCloudHost(plan)
      ? `\`opscrew rotate${flags}\` lists what it rotates here. After a leak of the deploy key, remove its line from /home/deploy/.ssh/authorized_keys on the server; deploys stop until a new key is there and in GitHub.`
      : `\`opscrew rotate${flags}\` lists what it rotates here. GitHub signs in there without a stored key.`,
  );
}

/** What `opscrew rotate`'s listing adds for an app a cloud runs; nothing elsewhere. */
export function cloudRotationLine(plan: DeployPlan, flags: string): string | undefined {
  const cloud = managedCloudName(plan.target.provider);
  const known = secretsOf(plan);
  const key =
    storageKeyVariables(plan) === undefined
      ? []
      : [
          `\`opscrew rotate ${CLOUD_STORAGE}${flags}\` replaces the key that the app's S3 client signs in to its bucket with, deploys the app and deletes the old key.`,
        ];
  const emailInfo = managedEmailOf(plan);
  const emailLine =
    emailInfo?.mode === "smtp"
      ? isCloudHost(plan)
        ? [
            `On EC2 + Compose, ${emailInfo.displayName} (${emailInfo.service}) reads SMTP_USER/SMTP_PASS from OPSCREW_APP_ENV; switch to \`ses-api\` for automatic IAM-role rotation, or remove the old key in IAM and re-run \`opscrew provision${flags}\`.`,
          ]
        : [
            `\`opscrew rotate ${CLOUD_EMAIL}${flags}\` performs a zero-downtime dual-key swap of ${emailInfo.displayName} SMTP credentials (SMTP_USER, SMTP_PASS), deploys the app and deletes the old key.`,
          ]
      : emailInfo?.autoRotates === true
        ? [
            `${emailInfo.displayName} (${emailInfo.service}) uses the app's IAM role with zero static keys (credentials rotate automatically).`,
          ]
        : [];
  if (cloud === undefined || (isCloudHost(plan) && emailLine.length === 0)) return undefined;
  const secrets =
    known.length === 0 || isCloudHost(plan)
      ? []
      : [
          `The app's secrets on ${cloud} (${listText(known)}) are in its own store: set one to its new value in this terminal, then \`opscrew rotate app:<NAME>${flags}\` writes it there. For one OpsCrew generates it makes the new value itself, and \`opscrew rotate ${CLOUD_DATABASE}${flags}\` gives the app's database a new password.`,
        ];
  const lines = [...secrets, ...key, ...emailLine];
  return lines.length === 0 ? undefined : lines.join(" ");
}
