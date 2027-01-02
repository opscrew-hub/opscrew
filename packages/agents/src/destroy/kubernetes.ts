import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  applyK8s,
  assertNotHeld,
  K8S_VOLUME_CLAIM,
  type K8sPlan,
  type K8sResourceRef,
  type PlanK8sResult,
  planK8s,
} from "@opscrew/connector-kubernetes";
import type { ApprovalRecord, ResourceChange } from "@opscrew/contracts";
import { listText, OpsCrewError, plural } from "@opscrew/core";
import {
  INGRESS_ADDRESS_VARIABLE,
  kubernetesCloudflare,
  kubernetesTarget,
  offsitePlace,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases, snapshotOffsiteOf } from "@opscrew/plan-schema";
import { planUptimeTeardown } from "../check/uptime";
import type { PhaseDeps } from "../context";
import {
  describeK8sPlan,
  kubernetesRecordFile,
  readKubernetesRecord,
  resolveK8sClient,
  saveK8sPlan,
  setAsideText,
} from "../provision/kubernetes-client";
import { leftRotation, leftRotationText } from "../rotate/kubernetes-left";
import { planWhere } from "../runners/words";
import { hasDeployment, hasState } from "../shared";
import { refusalReason } from "../shared/approvals";
import {
  applyCloudflareRemoval,
  approveCloudflareRemoval,
  type CloudflareRemoval,
  type CloudflareRemovalWords,
  COMMAND,
  checkCloudflare,
  checkPauseNote,
  containerImagesLeft,
  deploymentFiles,
  deploySecretsLeft,
  pauseCheckForTeardown,
  previewCloudflareRemoval,
  recordTeardown,
  removeDeploySecrets,
  requireInfraCode,
  resolveGitHub,
  setupEngine,
  teardownScope,
  teardownStateNotHere,
  typeNameHint,
} from "./common";
import { type DeletionSession, deletionSession, discardPlan } from "./deletion";
import { databasesLeft, namespaceLeft } from "./kubernetes-namespace";
import { nothingLeftToDelete, StoppedAfterPlanning } from "./plan-only";
import type { DestroyOptions, DestroyPreview, DestroyResult } from "./types";

/** An address for the engine's required variable when this computer has none: a removal uses none. */
const NO_ADDRESS = "192.0.2.1";

/** How the Cloudflare part of the teardown is worded. */
function removalWords(plan: DeployPlan, namespace: string): CloudflareRemovalWords {
  return {
    what:
      kubernetesCloudflare(plan) === "tunnel"
        ? "Cloudflare Tunnel and DNS records"
        : "DNS records on Cloudflare",
    place: `the namespace ${namespace} of your cluster`,
    tunnelAfter:
      "Cloudflare deletes a tunnel only after its connector has stopped, and the connector runs in your cluster,",
    stays: `The Namespace "${namespace}" and every resource in it that OpsCrew didn't create stay as they are.`,
  };
}

/** The removal of the app's Cloudflare root, previewed: what it deletes, and its engine's session. */
interface EdgeRemoval {
  session: DeletionSession;
  resources: ResourceChange[];
  confirmed: ReadonlySet<string>;
}

/** {@link EdgeRemoval} of `plan`; `undefined` when OpsCrew made nothing for it at Cloudflare. */
async function edgeRemoval(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions,
  words: CloudflareRemovalWords,
): Promise<EdgeRemoval | undefined> {
  if (kubernetesCloudflare(plan) === undefined) return undefined;
  if (!(await hasState(deps.paths))) {
    // A record never made (its Ingress had no address yet) leaves no state, a deployed one does.
    if (!hasDeployment(plan) || plan.deployment.lastPlanHash === undefined) return undefined;
    throw await teardownStateNotHere(deps.paths.root, plan);
  }
  await requireInfraCode(deps, plan, "the removal of the app's Cloudflare resources");
  await checkCloudflare(deps, plan, options.services ?? {});
  const setup = await setupEngine(deps, plan, options);
  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const env = { ...setup.env, [INGRESS_ADDRESS_VARIABLE]: record?.ingressAddress ?? NO_ADDRESS };
  const session = deletionSession(teardownScope(deps, plan, "kubernetes", options.planOnly), {
    ...setup,
    env,
    dir: join(deps.paths.root, plan.infra.dir),
  });
  const { resources, confirmed } = await previewCloudflareRemoval(session, words);
  return resources.length === 0 ? undefined : { session, resources, confirmed };
}

/** The namespace's part of the teardown, approved by its hash. */
async function approveClusterRemoval(
  deps: PhaseDeps,
  plan: DeployPlan,
  planned: PlanK8sResult,
  notes: readonly string[],
): Promise<ApprovalRecord> {
  const { namespace } = kubernetesTarget(plan);
  const name = plan.app.name;
  const count = plural(leaving(planned.plan).length, "OpsCrew-managed resource");
  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `Delete ${count} of ${name} in namespace "${namespace}"`,
    details: deps.redactor.redact(
      [
        describeK8sPlan(planned, plan),
        `Namespace "${namespace}" and any user-owned resources without OpsCrew labels will NOT be deleted.`,
        ...notes,
      ].join("\n"),
    ),
    planHash: planned.hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The Kubernetes teardown was not approved${refusalReason(approval)}. Nothing in namespace "${namespace}" was deleted.`,
      { hint: typeNameHint(name) },
    );
  }
  await deps.approvals.assertApprovedK8sPlan(planned.hash, { allowDestroy: true });
  return approval;
}

/** Everything a plan of the namespace's removal deletes, the databases' volumes last. */
const leaving = ({ prune, deleteVolumes = [] }: K8sPlan): K8sResourceRef[] => [
  ...prune,
  ...deleteVolumes.map(({ name }) => ({ ...K8S_VOLUME_CLAIM, name })),
];

/** What goes for good with the databases' volumes, and which copies stay. */
function dataLoss(
  plan: DeployPlan,
  { plan: { deleteVolumes = [] }, setAside }: Pick<PlanK8sResult, "plan" | "setAside">,
): string | undefined {
  if (deleteVolumes.length === 0) return undefined;
  const { namespace } = kubernetesTarget(plan);
  const one = deleteVolumes.length === 1;
  const offsite = snapshotOffsiteOf(plan);
  return [
    `This deletes ${one ? "the volume" : "the volumes"} ${listText(deleteVolumes.map(({ name, uid }) => `"${name}" (uid ${uid})`))} in namespace "${namespace}", with all the data of ${one ? "its database" : "their databases"}, and ${one ? "its" : "their"} passwords.`,
    ...setAsideText(setAside),
    `Where the storage class says so, ${one ? "the disk goes" : "the disks go"} with it at once, and nobody can bring it back (\`kubectl get storageclass\` shows it under RECLAIMPOLICY).`,
    offsite === undefined
      ? "The plan keeps no copy of the data anywhere else."
      : `Its snapshots in ${offsitePlace(plan, offsite)} stay.`,
  ].join(" ");
}

/** What a plan of the namespace's removal deletes, as the other targets' previews list it. */
const clusterChanges = (prune: readonly K8sResourceRef[]): ResourceChange[] =>
  prune.map((ref) => ({
    address: `${ref.kind}/${ref.name}`,
    type: ref.kind,
    name: ref.name,
    provider: "kubernetes",
    action: "delete" as const,
  }));

/**
 * `opscrew destroy` for an app in the user's cluster (`FR-11109`, ADR 0046):
 * - the namespace's resources that carry OpsCrew's ownership labels
 *   (`app.kubernetes.io/managed-by=opscrew,opscrew.dev/app=<app>,opscrew.dev/env=<env>`), by a
 *   `K8sPlan` approved with `allowDestroy` and the typed app name. Never the `Namespace` itself or
 *   anything of the user's in it. The volumes of its databases and their Secrets stay and are named,
 *   unless `deleteData` is set: then the same plan names them, and they go last;
 * - what OpsCrew made at Cloudflare (`iac-apply`): the record first, a tunnel last, since its
 *   connector runs in the namespace;
 * - the pipeline's secrets on GitHub (`github-secrets`). On GitLab they are named under what
 *   remains, as for every other target.
 *
 * Both plans are approved before anything is deleted.
 */
export async function destroyKubernetes(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions = {},
): Promise<DestroyResult> {
  const services = options.services ?? {};
  const { namespace } = kubernetesTarget(plan);
  const appName = plan.app.name;
  const words = removalWords(plan, namespace);

  deps.reporter.step(
    `Planning Kubernetes teardown in namespace "${namespace}" (OpsCrew-labeled resources only)`,
  );
  const { client } = await resolveK8sClient(deps, plan, services.kubernetes);
  const owner = { app: appName, environment: deps.paths.environment };
  await assertNotHeld(client, namespace, owner);
  const planned = await planK8s(client, {
    action: "destroy",
    app: appName,
    environment: deps.paths.environment,
    namespace,
    manifests: [],
    secrets: [],
    ...(options.deleteData === true && { deleteData: true }),
  });
  const { prune } = planned.plan;
  const goes = leaving(planned.plan);
  const dataWarning = dataLoss(plan, planned);
  const { flag } = await planWhere(deps.paths.root, plan);
  // Defense-in-depth: guarantee Namespace is never in the prune list.
  if (prune.some((ref) => ref.kind === "Namespace")) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refusing to delete Namespace "${namespace}": OpsCrew destroy never deletes a Kubernetes Namespace.`,
    );
  }
  const files = await deploymentFiles(deps, plan);
  const rotation =
    options.deleteData === true ? undefined : await leftRotation(client, plan, owner.environment);
  const passwords = rotation && leftRotationText(plan, rotation, flag);
  const kept = [
    ...databasesLeft(plan, planned, flag),
    ...(passwords === undefined ? [] : [`${passwords.said}. ${passwords.hint}`]),
  ];
  const left = [...kept, ...(await namespaceLeft(deps, plan, client, planned.kept.length > 0))];
  if (options.deleteData === true && dataWarning === undefined) {
    for (const warning of planned.warnings) deps.reporter.warn(deps.redactor.redact(warning));
    deps.reporter.info(
      `No volume of a database of ${appName}'s was found in namespace "${namespace}", so there is no data to delete.`,
    );
  }
  const edge = await edgeRemoval(deps, plan, options, words);

  const nothing = goes.length === 0 && edge === undefined;
  if (nothing && options.planOnly === true) {
    deps.reporter.info(nothingLeftToDelete(COMMAND));
    throw new StoppedAfterPlanning();
  }
  if (nothing && !hasDeployment(plan)) {
    await rm(kubernetesRecordFile(deps.paths), { force: true });
    deps.reporter.info(`No OpsCrew-managed resources were found in namespace "${namespace}".`);
    return {
      destroyed: [],
      secretsRemoved: [],
      remaining: left,
      k8sPlan: planned.hash,
    };
  }

  // What goes, shown and confirmed once.
  const github = await resolveGitHub(deps, plan, services);
  const uptime = await planUptimeTeardown(deps, plan, { services, github, command: COMMAND });
  const pauseNotes = checkPauseNote(plan, uptime);
  await saveK8sPlan(deps.paths, planned.plan, planned.hash);
  const preview: DestroyPreview = {
    name: appName,
    provider: "kubernetes",
    deleteProtection: false,
    resources: [...clusterChanges(goes), ...(edge?.resources ?? [])],
    snapshot: false,
    ...(dataWarning !== undefined && { dataWarning }),
    confirmPrompt: `Type "${appName}" to delete ${plural(goes.length, "OpsCrew-managed resource")} in namespace "${namespace}"${dataWarning === undefined ? "" : ", with the data of its databases,"}${edge === undefined ? "" : ` and the app's ${words.what}`} (the Namespace itself and user-owned resources will NOT be deleted):`,
  };
  if (dataWarning !== undefined) deps.reporter.warn(dataWarning);
  else for (const line of kept) deps.reporter.info(line);
  const confirmed = options.confirm === undefined || (await options.confirm(preview));
  if (options.planOnly === true) throw new StoppedAfterPlanning();
  if (!confirmed) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The Kubernetes teardown was not confirmed. Nothing in namespace "${namespace}" was deleted.`,
      { hint: typeNameHint(appName) },
    );
  }

  let removal: CloudflareRemoval | undefined;
  let clusterApproval: ApprovalRecord | undefined;
  let deletedAtCloudflare: ResourceChange[] = [];
  let deleted: K8sResourceRef[] = [];
  let leavingVolumes: readonly string[] = [];
  try {
    if (edge !== undefined) {
      removal = await approveCloudflareRemoval(edge.session, {
        confirmed: edge.confirmed,
        appChanges: goes.length > 0,
        words,
        notes: goes.length === 0 ? pauseNotes : [],
      });
    }
    if (goes.length > 0) {
      clusterApproval = await approveClusterRemoval(deps, plan, planned, [
        ...(dataWarning === undefined ? [] : [dataWarning]),
        ...(removal?.tunnel === true
          ? [
              `${words.tunnelAfter} so this goes first; the approved Cloudflare plan follows once Cloudflare reports no active connections for the tunnel.`,
            ]
          : []),
        ...pauseNotes,
      ]);
    }
    // The record goes before the cluster's part, which looks for itself too late for it.
    await assertNotHeld(client, namespace, owner, "nothing was deleted");
    if (edge !== undefined && removal !== undefined && !removal.tunnel) {
      deletedAtCloudflare = await applyCloudflareRemoval(edge.session, removal, services.sleep);
    }
    if (clusterApproval !== undefined) {
      deps.reporter.step(
        `Deleting ${plural(goes.length, "OpsCrew-managed resource")} in namespace "${namespace}"`,
      );
      const applied = await applyK8s(client, planned.plan, {
        approvedHash: planned.hash,
        allowDestroy: true,
        confirmPhrase: appName,
        expectedConfirmPhrase: appName,
        ...(services.kubernetes?.wait !== undefined && { wait: services.kubernetes.wait }),
      });
      leavingVolumes = applied.leavingVolumes;
      deleted = [
        ...applied.pruned,
        ...applied.deletedVolumes.map((name) => ({ ...K8S_VOLUME_CLAIM, name })),
      ];
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: "destroy Kubernetes workloads",
        target: "kubernetes",
        decision: "allow",
        detail: `namespace=${namespace} deleted=${deleted.length}${applied.deletedVolumes.length === 0 ? "" : ` volumes=${applied.deletedVolumes.join(",")}`} hash=${applied.planHash.slice(0, 12)}`,
      });
      deps.reporter.success(
        `Deleted ${plural(deleted.length, "OpsCrew-managed resource")} in namespace "${namespace}".`,
      );
    }
    if (edge !== undefined && removal?.tunnel === true) {
      deletedAtCloudflare = await applyCloudflareRemoval(edge.session, removal, services.sleep);
    }
  } finally {
    // Never left behind for a later apply (applyCloudflareRemoval deletes it, too).
    if (removal !== undefined) await discardPlan(removal.summary);
  }

  await pauseCheckForTeardown(deps, github, plan, clusterApproval ?? removal?.approval, uptime);
  const copies = snapshotOffsiteOf(plan);
  const secretsRemoved = await removeDeploySecrets(deps, github, {
    plan,
    done: "The app is removed from your cluster.",
    reach: "your cluster",
  });
  await recordTeardown(deps, plan, [removal?.approval, clusterApproval], {
    summary: `Deleted ${plural(deleted.length, "OpsCrew-managed resource")} in namespace "${namespace}".`,
    forgetAddress: false,
  });
  // Nothing runs there any more: the app may now go to another namespace or cluster.
  await rm(kubernetesRecordFile(deps.paths), { force: true });

  return {
    destroyed: [...clusterChanges(deleted), ...deletedAtCloudflare],
    secretsRemoved,
    remaining: [
      ...left,
      ...leavingVolumes.map(
        (name) =>
          `The volume "${name}": the cluster was told to delete it, and it goes once its database's Pod is gone. \`kubectl get pvc,pod -n ${namespace}\` shows both. A Pod that stays may be on a node that doesn't answer (\`kubectl get nodes\`).`,
      ),
      ...(dataWarning !== undefined && copies !== undefined
        ? [`The snapshots of the deleted data, in ${offsitePlace(plan, copies)}.`]
        : []),
      // What the plan names and this namespace never had.
      ...(kubernetesDatabases(plan).length === 0 || plan.externalServices.length > 0
        ? ["Databases outside the cluster are untouched."]
        : []),
      ...deploySecretsLeft(github, { plan, removed: secretsRemoved }),
      containerImagesLeft(github, plan),
      `The deployment files in the repository (${files.folder}/ and ${plan.cicd.workflowPath}). Pushes still build an image, but the deploy fails until \`${files.provision}\` sets the namespace up again from these files.`,
    ],
    k8sPlan: planned.hash,
  };
}
