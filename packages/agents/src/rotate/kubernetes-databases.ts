/**
 * New passwords for the databases in an app's namespace (feature 125, D6). Nothing of it runs in a
 * database's own Pod: a Job changes every login's password in one transaction, then the namespace's
 * Secrets get the new ones, then the app's pods are replaced. One plan, approved by its hash, covers
 * all three.
 *
 * The values are the other targets': made by `newRotationValues` and kept in the environment's
 * unfinished rotation until it is done or undone. Every step can run again and then changes nothing,
 * so a run that stopped goes on by starting over with the same values, and its undo is the same run
 * with the two sides swapped.
 */
import {
  applyK8s,
  assertNotHeld,
  type K8sClient,
  type K8sPlanSecretInput,
  type K8sResource,
  k8sSecretAggregateHash,
  observeNamespaceStatus,
  planK8s,
  type SeenSecrets,
} from "@opscrew/connector-kubernetes";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  type DatabasePasswords,
  k8sAppSecretName,
  k8sDatabaseName,
  k8sDatabaseSecret,
  k8sPasswordsSecret,
  k8sReleaseSecretName,
  k8sTunnelSecretName,
  kubernetesDatabaseFacts,
  kubernetesTarget,
  releaseVariables,
  renderPasswordsJob,
  serviceSpec,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases, type PlanService } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  describeK8sPlan,
  ensureK8sValueKey,
  readKubernetesRecord,
  resolveK8sClient,
  saveK8sPlan,
  writeKubernetesRecord,
} from "../provision/kubernetes-client";
import { renderAppManifests } from "../provision/kubernetes-manifests";
import { decodedSecret, requireClusterValues } from "../provision/kubernetes-values";
import type { ProvisionServices } from "../provision/types";
import { restoreCommand } from "../secrets/store";
import { PlanRefusedError } from "../shared/approvals";
import { continued } from "../shared/errors";
import { recoveryCopyText, refuseConflicts, rolledDeployments } from "./kubernetes";
import { assertNoLeftRotation } from "./kubernetes-left";
import { assertValuesCurrent } from "./record";
import { completePendingRotation, newRotationValues, serviceSides, swapAppRecord } from "./values";
import {
  beganElsewhere,
  dropPendingRotation,
  forgetPlannedRotation,
  keepPendingRotation,
  nothingToUndo,
  OLD_VALUES_ENDED,
  type PendingRotation,
  readPendingRotation,
  rotateCommand,
  sameNames,
  unfinishedRotation,
  type ValuePair,
} from "./values-pending";

/** Options of {@link rotateKubernetesDatabases}. */
export interface RotateKubernetesDatabasesOptions {
  /** Puts the old passwords of an unfinished rotation back. */
  undo?: boolean;
  /** The hash approved ahead (`--approve`). */
  approveHash?: string;
  services?: ProvisionServices;
}

/** What {@link rotateKubernetesDatabases} did; no value of it is a secret. */
export interface RotateKubernetesDatabasesResult {
  /** Absent for an undo that only forgot a plan. */
  planHash?: string;
  applied: boolean;
  /** The old passwords are back. */
  undone?: true;
}

const SIDE_WORDS: Readonly<Record<keyof ValuePair, { passwords: string; title: string }>> = {
  new: { passwords: "new passwords", title: "Change the passwords" },
  old: { passwords: "old passwords", title: "Put back the old passwords" },
};

/** The databases `names` of `plan` in its namespace, in the plan's order. */
function databasesNamed(plan: DeployPlan, names: readonly string[], flags: string): PlanService[] {
  const databases = kubernetesDatabases(plan);
  const other = names.find((name) => !databases.some((service) => service.name === name));
  if (other !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${other} is no database of ${plan.app.name} in its namespace. Nothing was changed.`,
      { hint: `Run \`opscrew rotate${flags}\` to list what it can rotate.` },
    );
  }
  return databases.filter(({ name }) => names.includes(name));
}

/** Refuses before anything is asked while a database can't take a new password. */
async function requireRunning(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: K8sClient,
  services: readonly PlanService[],
  flags: string,
  again: string,
): Promise<void> {
  const { namespace } = kubernetesTarget(plan);
  const { databases = [] } = await observeNamespaceStatus(client, namespace, {
    app: plan.app.name,
    environment: deps.paths.environment,
  });
  for (const { name } of services) {
    const seen = databases.find(({ database }) => database === name);
    if (seen?.state === "ready") continue;
    if (seen === undefined || seen.state === "kept") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The database ${name} of the plan doesn't run in namespace "${namespace}". Nothing was changed.`,
        { hint: `Run \`opscrew provision${flags}\` first, then \`${again}\`.` },
      );
    }
    const { text, detail, hint } = seen.problem ?? { text: "it isn't ready yet" };
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The database ${name} doesn't take logins now, so its password can't change: ${text}${detail === undefined ? "" : ` (${deps.redactor.redact(detail)})`}. Nothing was changed.`,
      {
        hint: `${hint === undefined ? `\`opscrew status${flags}\` says more.` : hint} Then run \`${again}\`.`,
      },
    );
  }
}

/**
 * Whether the namespace's Secret of each database has passwords of `began`, the old ones or the new:
 * with others, another computer changed them since, and no value of this rotation works any more.
 */
async function stillOurs(
  plan: DeployPlan,
  client: K8sClient,
  passwords: readonly DatabasePasswords[],
): Promise<boolean> {
  const { namespace } = kubernetesTarget(plan);
  for (const { service, from, to } of passwords) {
    const ref = { apiVersion: "v1", kind: "Secret", name: k8sDatabaseName(plan, service) };
    const live = decodedSecret(await client.getResource(namespace, ref));
    if (live === undefined) continue;
    const sides = [from, to].map((side) => k8sDatabaseSecret(plan, service, side).values);
    const known = Object.entries(live).every(([name, value]) =>
      sides.some((side) => side[name] === undefined || side[name] === value),
    );
    if (!known) return false;
  }
  return true;
}

/** The namespace's Secrets with the passwords of `side`, and the hash the app's pods get. */
async function secretsWith(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: K8sClient,
  values: PendingRotation | Awaited<ReturnType<typeof newRotationValues>>,
  side: keyof ValuePair,
  valueKey: Uint8Array,
  provision: string,
): Promise<{
  planSecrets: K8sPlanSecretInput[];
  secretValues: Record<string, Record<string, string>>;
  aggregateHash: string;
}> {
  const { namespace, tunnel } = kubernetesTarget(plan);
  const live = async (name: string) => {
    const secret = await client.getResource(namespace, { apiVersion: "v1", kind: "Secret", name });
    const found = decodedSecret(secret);
    if (found === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The Secret "${name}" isn't in namespace "${namespace}". Nothing was changed.`,
        { hint: `Run \`${provision}\` first, which writes it, then run this command again.` },
      );
    }
    for (const [key, value] of Object.entries(found)) deps.redactor.addLiteral(value, key);
    return { ...found };
  };
  const sides = await serviceSides(deps, plan, values, side);
  const appName = k8sAppSecretName(plan);
  // From the namespace: the user's own values may be newer there than on this computer.
  const app = swapAppRecord(plan, await live(appName), values, sides, side);
  const inHash: K8sPlanSecretInput[] = [{ name: appName, type: "Opaque", values: app }];
  if (tunnel === "cloudflare") {
    const name = k8sTunnelSecretName(plan);
    inHash.push({ name, values: await live(name) });
  }
  const planSecrets: K8sPlanSecretInput[] = [inHash[0] as K8sPlanSecretInput];
  for (const service of kubernetesDatabases(plan)) {
    if (values.services[service.name] === undefined) continue;
    planSecrets.push(k8sDatabaseSecret(plan, service, sides.to[service.name] ?? {}));
  }
  const release = k8sReleaseSecretName(plan);
  if (release !== undefined) {
    const logins = releaseVariables(plan, (service, name) => {
      const value = sides.to[service.name]?.[name];
      if (value === undefined) throw new Error(`${service.name} has no secret ${name}.`);
      return value;
    });
    planSecrets.push({ name: release, type: "Opaque", values: logins });
  }
  return {
    planSecrets,
    secretValues: Object.fromEntries(planSecrets.map(({ name, values: of }) => [name, { ...of }])),
    aggregateHash: k8sSecretAggregateHash(valueKey, inHash),
  };
}

/** What the approval says besides the cluster's plan. */
export function rotationSteps(
  plan: DeployPlan,
  services: readonly PlanService[],
  side: keyof ValuePair,
  again: string,
): string[] {
  const { namespace } = kubernetesTarget(plan);
  const names = listText(services.map(({ name }) => name));
  const { passwords } = SIDE_WORDS[side];
  const inClear = services
    .filter((service) => kubernetesDatabaseFacts(service).loginsInClear === true)
    .map(({ name }) => name);
  return [
    `${services.map((service) => `${serviceSpec(service.kind).title} ${service.name}`).join(", ")}: the ${passwords} come in three steps.`,
    `1. A Job in namespace "${namespace}" logs in to ${names} and sets the ${passwords}. If it fails, the database keeps the ones it has; one cut off in the middle may have some of the others, and the command goes on from there. It reads them from a Secret of its own; both are deleted after step 2, and stay if it stops before.`,
    ...(inClear.length === 0
      ? []
      : [
          `   A login to ${listText(inClear)} sends the password as it is over the cluster's network, which isn't encrypted: the Job's do, as the app's own do each time they connect.`,
        ]),
    `2. The namespace's Secrets get the ${passwords}.`,
    "3. The app's pods are replaced one after another and start with them.",
    ...(side === "new" ? [`Then ${recoveryCopyText(plan)}`] : []),
    "From step 1 until a pod is replaced, usually a minute or two, it keeps the connections it has and can't open a new one. So don't deploy meanwhile; a scheduled job or a snapshot that starts then fails, and works the next time.",
    side === "new"
      ? `If it stops halfway, both sets of passwords stay on this computer: \`${again}\` goes on, and \`${again} --undo\` puts the old ones back.`
      : `If it stops halfway, \`${again} --undo\` goes on.`,
  ];
}

/**
 * `opscrew rotate <database>` on a cluster, and its `--undo`. Refuses before anything is made or
 * asked when another rotation is unfinished, when this computer doesn't have the passwords the
 * namespace has (#580) and when a database doesn't run.
 * @throws OpsCrewError `APPROVAL_REFUSED` with nothing changed; or the failed step's error, which
 * says whether the app can still log in, and how to go on or back.
 */
export async function rotateKubernetesDatabases(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: RotateKubernetesDatabasesOptions = {},
): Promise<RotateKubernetesDatabasesResult> {
  const { root, environment, app } = deps.paths;
  const { namespace, hpa } = kubernetesTarget(plan);
  const k8sServices = options.services?.kubernetes;
  const flags = await commandFlags(root, environment, app);
  const services = databasesNamed(plan, names, flags);
  const named = services.map(({ name }) => name);
  const again = rotateCommand(named, flags);
  const provision = `opscrew provision${flags}`;

  const existing = await readPendingRotation(deps);
  const reused = existing !== undefined && sameNames(existing.names, named) ? existing : undefined;
  if (existing !== undefined && existing.step !== "planned") {
    if (reused === undefined) throw unfinishedRotation(existing, environment, flags);
    if (existing.target !== "kubernetes") throw beganElsewhere(existing, "kubernetes", again);
  }
  const began = reused?.step === "planned" ? undefined : reused;
  const side = options.undo === true ? "old" : "new";
  if (side === "old") {
    if (reused === undefined) throw nothingToUndo(named, environment);
    if (began === undefined) {
      await forgetPlannedRotation(deps, named);
      return { applied: false, undone: true };
    }
  }

  const { client, contextName } = await resolveK8sClient(deps, plan, k8sServices);
  await assertNotHeld(client, namespace, { app: plan.app.name, environment });
  const noOther = (ours?: readonly string[]) =>
    assertNoLeftRotation(
      client,
      plan,
      environment,
      flags,
      "so OpsCrew starts no other one. Nothing was changed.",
      ours,
    );
  let compared: SeenSecrets = {};
  if (began === undefined) {
    await noOther();
    await assertValuesCurrent(deps);
    compared = await requireClusterValues(deps, plan, client, {
      again,
      copies: provision,
    });
  }
  const values = reused ?? (await newRotationValues(deps, services));
  const sides = await serviceSides(deps, plan, values, side);
  const passwords = services.map((service) => ({
    service,
    from: sides.from[service.name] ?? {},
    to: sides.to[service.name] ?? {},
  }));
  if (began !== undefined && !(await stillOurs(plan, client, passwords))) {
    if (side === "old") {
      await dropPendingRotation(deps);
      deps.reporter.warn(
        `Another computer has changed the passwords of ${listText(named)} since, so there are no old ones to put back: OpsCrew forgot this computer's unfinished rotation and changed nothing in the cluster. Get the passwords the cluster has from the recovery copy before the next \`${provision}\` here.`,
      );
      return { applied: false, undone: true };
    }
    const restore = await restoreCommand(deps.paths, plan.app.name);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The passwords of ${listText(named)} in your cluster are neither the old nor the new ones of this unfinished rotation: another computer changed them since. Nothing was changed.`,
      {
        hint: `Run \`${again} --undo\`, which only forgets this rotation here${restore === undefined ? "" : `, then \`${restore}\` with your age key for the passwords the cluster has`}.`,
      },
    );
  }
  const oneTime = k8sPasswordsSecret(plan, passwords);
  if (began !== undefined) await noOther(Object.values(oneTime.values));
  await requireRunning(
    deps,
    plan,
    client,
    services,
    flags,
    `${again}${side === "old" ? " --undo" : ""}`,
  );

  const { title, passwords: words } = SIDE_WORDS[side];
  deps.reporter.step(`Planning the ${words} of ${listText(named)} in namespace "${namespace}"`);
  const valueKey = await ensureK8sValueKey(deps, k8sServices?.randomBytes);
  const { planSecrets, secretValues, aggregateHash } = await secretsWith(
    deps,
    plan,
    client,
    values,
    side,
    valueKey,
    provision,
  );
  const { bundle, awaitingFirstImage, databaseImages } = await renderAppManifests(deps, plan, {
    client,
    services: k8sServices,
    user: "running",
  });
  const deployments = rolledDeployments(bundle, aggregateHash);
  const planned = await planK8s(client, {
    action: "rotate",
    app: plan.app.name,
    environment,
    namespace,
    manifests: deployments,
    secrets: planSecrets,
    valueKey,
    hpaEnabled: hpa !== undefined,
    passwords: {
      job: renderPasswordsJob(plan, services, databaseImages) as unknown as K8sResource,
      secret: oneTime,
    },
  });
  refuseConflicts(deps, planned, namespace, again);
  const { hash } = planned;
  const command = `${again}${side === "old" ? " --undo" : ""}`;
  if (options.approveHash !== undefined && options.approveHash.toLowerCase() !== hash) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `--approve ${options.approveHash} does not match the current plan ${hash}. Nothing was changed.`,
      { hint: `Look at the plan, then approve ${hash}.` },
    );
  }
  await saveK8sPlan(deps.paths, planned.plan, hash);
  const pending: PendingRotation = {
    names: values.names,
    services: values.services,
    hash,
    step: began === undefined ? "planned" : "started",
    target: "kubernetes",
    version: began === undefined ? deps.version : began.version,
  };
  // Kept before the approval, so a run approved by the hash shown has the same values.
  await keepPendingRotation(deps, pending);
  const details = deps.redactor.redact(
    [...rotationSteps(plan, services, side, again), describeK8sPlan(planned, plan)].join("\n"),
  );
  deps.reporter.info(details);
  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `${title} of ${listText(named)} in ${environment}`,
    details,
    planHash: hash,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: `plan for the ${words} of ${listText(named)}`,
      ...(approval.reason !== undefined && { reason: approval.reason }),
      unchanged: `Nothing in namespace "${namespace}" was changed.`,
      hint: `To apply it without a question, run: ${command} --approve ${hash}`,
    });
  }
  await deps.approvals.assertApprovedK8sPlan(hash);

  // From here on the database may have the other passwords, whatever cuts this run.
  await keepPendingRotation(deps, { ...pending, step: "started" });
  const audit = (action: string, decision: "approved" | "refused") =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target: "kubernetes",
      decision,
      detail: `namespace=${namespace} databases=${named.join(",")} hash=${hash.slice(0, 12)}`,
    });
  await audit(side === "new" ? "rotation started" : "undo of a rotation started", "approved");
  deps.reporter.step(`Setting the ${words} of ${listText(named)} and replacing the app's pods`);
  let changing = false;
  try {
    await applyK8s(client, planned.plan, {
      approvedHash: hash,
      secrets: { ...secretValues, [oneTime.name]: oneTime.values },
      valueKey,
      seen: { ...planned.seen, ...compared },
      onFirstChange: () => {
        changing = true;
      },
      ...(awaitingFirstImage && {
        awaitingImage: new Set(deployments.map(({ metadata }) => metadata.name)),
      }),
      ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
    });
  } catch (error) {
    if (!changing) {
      await keepPendingRotation(deps, pending);
      throw error;
    }
    await audit(side === "new" ? "rotation stopped" : "undo of a rotation stopped", "refused");
    throw continued(error, {
      said: `The ${words} of ${listText(named)} are only partly in place, and both sets stay on this computer. If the database took them already, the app's running pods can't open new connections to it.`,
      next:
        side === "new"
          ? `Then run \`${again}\` to go on, or \`${again} --undo\` to put the old passwords back. Either one lets the app log in again.`
          : `Then run \`${again} --undo\` again, which lets the app log in again.`,
    });
  }

  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  if (record !== undefined) {
    await writeKubernetesRecord(deps.paths, {
      ...record,
      ...(contextName !== undefined && { contextName }),
      lastPlanHash: hash,
      updatedAt: deps.clock.now().toISOString(),
    });
  }
  if (side === "old") {
    await dropPendingRotation(deps);
    await audit("rotation undone", "approved");
    deps.reporter.success(
      `Put the old passwords of ${listText(named)} back: the database, the namespace's Secrets and the app's pods have them, as before the rotation.`,
    );
    return { planHash: hash, applied: true, undone: true };
  }
  await completePendingRotation(deps, plan, values);
  await audit("rotation finished", "approved");
  deps.reporter.success(
    `Changed the passwords of ${listText(named)}: the app's pods run on the new ones, and ${OLD_VALUES_ENDED}`,
  );
  return { planHash: hash, applied: true };
}
