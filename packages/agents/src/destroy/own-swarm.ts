import { join } from "node:path";
import {
  applySwarmAddonPlan,
  applySwarmAutoscalePlan,
  applySwarmPlan,
  applySwarmSnapshotSchedule,
  forgetSwarmSnapshotRun,
  inspectOwnSwarmSnapshotSchedule,
  inspectSwarmAddonState,
  inspectSwarmAutoscaleHost,
  inspectSwarmHost,
  planSwarmAddonRemove,
  planSwarmAutoscaleRemove,
  planSwarmRemove,
  planSwarmSnapshotSchedule,
  SWARM_ADDON_NAMES,
  type SwarmAddonLiveMeta,
  swarmAddonPlanHash,
  swarmAddonStackName,
  swarmPlanHash,
  swarmSnapshotScheduleHash,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, ApprovalRequest, ResourceChange } from "@opscrew/contracts";
import { exists, listText, OpsCrewError } from "@opscrew/core";
import { DEPLOY_SECRETS, deploySecretName } from "@opscrew/iac-templates";
import { type DeployPlan, snapshotScheduleOf } from "@opscrew/plan-schema";
import {
  isItsSwarmAddon,
  swarmAddonRemovalNotes,
  swarmAddonSharing,
  swarmSecretsLeftText,
} from "../addons/swarm-share";
import type { PhaseDeps } from "../context";
import { readOwnSwarmPin, removeOwnSwarmPin, resolveOwnSwarmNode } from "../own/swarm";
import { providerBucket } from "../provision";
import { existingStateEngine, hasDeployment, hasState, refusalReason } from "../shared";
import { connectOwnServer } from "../shared/own-server";
import { halfRestoredParts } from "../snapshot/swarm";
import { recordTeardown } from "./common";
import {
  type BucketDeleted,
  type BucketDeletion,
  bucketDeletionWarning,
  bucketKept,
  bucketStays,
  deleteBucket,
  discardBucketDeletion,
  planBucketDeletion,
} from "./storage";
import type { DestroyOptions, DestroyResult } from "./types";

const SWARM_SERVER_STAYS =
  "Your server, Docker Swarm cluster, named data volumes, and any external DNS records or Cloudflare Tunnel stay intact: OpsCrew never leaves the Swarm, removes other stacks, deletes Swarm volumes, or changes external DNS automatically.";

/** Of the data that stays, what an unfinished restore left half changed (`half`). */
function halfRestoredStays(app: string, half: readonly string[]): string {
  return `The data of ${half.length === 0 ? "the app" : listText(half)} is only half restored, because a restore didn't finish: don't use its volume as it is. The snapshots in /srv/apps/${app}/.snapshots stay too, to take that data from.`;
}

/** What stays on GitHub, where destroy changes nothing for an app on the user's own Swarm. */
async function staysOnGitHub(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan): Promise<string[]> {
  const { workflowPath, branch } = plan.cicd;
  const secrets = [DEPLOY_SECRETS.buildEnv, DEPLOY_SECRETS.buildSecrets].map((name) =>
    deploySecretName(plan, name),
  );
  return [
    `The deploy workflow ${workflowPath}: it goes on building an image on each push to ${branch}. To stop that, delete the file there; the images it built are in the repository's packages on GitHub.`,
    ...((await exists(deps.paths.files.deploySecrets))
      ? [
          `The image's build values in GitHub Actions (${secrets.join(", ")}). Delete them in the repository's Settings → Secrets and variables → Actions.`,
        ]
      : []),
  ];
}

/**
 * Something OpsCrew set up on the manager beside the app's stack: the timers of its scheduled
 * snapshots, its autoscaler, or an add-on nobody else uses. Each goes only with an approval of its
 * own, by the hash of its removal; without one it stays, and the user is told.
 */
interface BesideRemoval {
  /** What stays when the removal isn't approved, in words. */
  what: string;
  request: ApprovalRequest & { planHash: string };
  /** The audit log's action, without the plan's hash. */
  action: string;
  removes: ResourceChange[];
  apply: () => Promise<unknown>;
}

const onOwnServer = (type: string, name: string): ResourceChange => ({
  address: `${type}.${name}`,
  action: "delete",
  type,
  name,
  provider: "own",
});

/**
 * Destroys any existing Cloudflare Access IaC root of an Own Swarm app (FR-11313, L3) — even if
 * `security.cloudflareAccess` was subsequently removed from `plan.yaml`.
 */
async function destroyOwnSwarmCloudflareAccess(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions,
): Promise<{ destroyed: ResourceChange[]; approvals: ApprovalRecord[] }> {
  const infraDir = join(deps.paths.root, plan.infra.dir);
  const statePresent =
    (await hasState(deps.paths)) ||
    (options.services?.engine !== undefined && (await exists(infraDir)));
  if (!statePresent) return { destroyed: [], approvals: [] };
  if (plan.dns.provider !== "cloudflare" && !(await exists(infraDir))) {
    return { destroyed: [], approvals: [] };
  }

  const { engine, env } = await existingStateEngine(deps, plan, {
    command: "opscrew destroy",
    ...(options.engine === undefined ? {} : { engine: options.engine }),
    ...(options.services === undefined ? {} : { services: options.services }),
  });
  await engine.init(infraDir, { env });
  const planFile = join(deps.paths.stateDir, "plans", "own-swarm-cf-access-destroy.tfplan");
  const summary = await engine.plan(infraDir, planFile, { destroy: true, env });
  if (summary.changes.length === 0) return { destroyed: [], approvals: [] };
  const decision = await deps.approvals.request({
    kind: "iac-apply",
    planHash: summary.planHash,
    title: `Destroy Cloudflare Access for "${plan.app.name}" on your own Docker Swarm`,
    details: summary.changes.map((c) => `${c.action}: ${c.address}`).join("\n"),
    allowDestroy: true,
    confirmPhrase: plan.app.name,
  });
  if (options.planOnly === true) return { destroyed: [], approvals: [] };
  if (!decision.approved) {
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      `Destroying Cloudflare Access for "${plan.app.name}" was not approved with typed confirmation "${plan.app.name}". Nothing in Cloudflare was changed.`,
    );
  }
  await engine.apply(
    infraDir,
    planFile,
    { approvedPlanHash: summary.planHash, allowDestroy: true },
    { env },
  );
  await deps.audit.append({
    kind: "iac",
    actor: "opscrew",
    action: `destroy Cloudflare Access for Own Swarm "${plan.app.name}" (${summary.planHash.slice(0, 12)})`,
    target: "cloudflare",
    decision: "allow",
  });
  return { destroyed: summary.changes, approvals: [decision] };
}

/**
 * Removes an app's Docker Swarm stack from the user's own Swarm manager over SSH (ADR 0045, T7507):
 * - Read-only `inspectSwarmHost` (audited).
 * - Validates active manager, cluster ID, AND data-node ID against `.opscrew/own-swarm.json` via
 *   `resolveOwnSwarmNode` BEFORE any branch, so an inactive Swarm, worker node, or mismatched
 *   cluster/node can NEVER silently delete `.opscrew/own-swarm.json` (L1).
 * - Requires destroy-grade SHA-256 hash approval (`allowDestroy: true` + typed stack name `opscrew-<app>`).
 * - The scheduled snapshots' timers, the autoscaler and unused add-ons each have an approval of their
 *   own, all asked before anything changes; one refused stays. `--plan-only` shows them all and stops.
 * - Forgets what a snapshot or a restore left (its hold, the counts of what it stopped), so an app
 *   deployed there again isn't blocked by it, and names the data one left half restored.
 * - Records the teardown in `opscrew/plan.yaml`, and names what stays on GitHub.
 * - Reports removed stack/files/pin in `destroyed` and cleans up `.opscrew/own-swarm.json`.
 */
export async function destroyOwnSwarm(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions = {},
): Promise<DestroyResult> {
  const stackName = swarmStackName(plan.app.name);
  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm state (read-only)");
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager before destroy (read-only)",
    target: "own server",
    decision: "allow",
  });

  // L1 & ADR 0045 §3: refuse inactive Swarm, worker node, missing IDs, or cluster/node mismatch
  // BEFORE checking stack absence or removing .opscrew/own-swarm.json.
  const resolved = await resolveOwnSwarmNode(deps.paths, plan, facts, "opscrew destroy");

  /**
   * The removal of the own Swarm's snapshot & drill systemd timers/units/scripts whenever they exist
   * on the manager (or are enabled in the plan), even if `snapshots.schedule` was already removed
   * from `plan.yaml` or the stack is already absent (B1, R3, S3).
   */
  const scheduleRemoval = async (): Promise<BesideRemoval[]> => {
    const existingSchedule = await inspectOwnSwarmSnapshotSchedule(session.remote, plan.app.name);
    const shouldRemove =
      existingSchedule.hasSnapshot ||
      existingSchedule.hasDrill ||
      snapshotScheduleOf(plan) !== undefined ||
      plan.snapshots?.drills?.schedule !== undefined;
    if (!shouldRemove) return [];
    const snapshots = `opscrew-swarm-snapshot-${plan.app.name}`;
    const drill = `opscrew-swarm-drill-${plan.app.name}`;
    const schedulePlan = planSwarmSnapshotSchedule({
      action: "remove",
      app: plan.app.name,
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
      serviceName: `${snapshots}.service`,
      timerName: `${snapshots}.timer`,
      scriptPath: `/srv/apps/${plan.app.name}/swarm-snapshot.sh`,
      drillMeta: {
        serviceName: `${drill}.service`,
        timerName: `${drill}.timer`,
        scriptPath: `/srv/apps/${plan.app.name}/swarm-drill.sh`,
      },
    });
    const planHash = swarmSnapshotScheduleHash(schedulePlan);
    return [
      {
        what: `the timers of the scheduled snapshots and restore drills (${snapshots}.timer, ${drill}.timer)`,
        request: {
          kind: "host-apply",
          planHash,
          title: `Remove Swarm snapshot & drill systemd timers for "${stackName}"`,
          details: [
            `Snapshot timer: ${snapshots}.timer`,
            `Restore drill timer: ${drill}.timer`,
          ].join("\n"),
          allowDestroy: true,
          confirmPhrase: stackName,
        },
        action: `remove Swarm snapshot & drill schedule timers for "${stackName}"`,
        removes: [onOwnServer("systemd_timer", snapshots), onOwnServer("systemd_timer", drill)],
        apply: () =>
          applySwarmSnapshotSchedule(session.remote, schedulePlan, {
            approvedHash: planHash,
            allowDestroy: true,
            confirmStackName: stackName,
          }),
      },
    ];
  };

  /**
   * The removal of the own Swarm autoscaler's systemd timer, drop-in, root-owned recipe, and optional
   * forced-command key whenever present on the manager (B4).
   */
  const autoscaleRemoval = async (): Promise<BesideRemoval[]> => {
    const existingAutoscale = await inspectSwarmAutoscaleHost(session.remote, plan.app.name);
    const shouldRemove =
      existingAutoscale.hasTimer ||
      existingAutoscale.hasDropIn ||
      existingAutoscale.installedRecipeSha256 !== undefined ||
      plan.scaling?.swarmAutoscale !== undefined;
    if (!shouldRemove || !existingAutoscale.active || !existingAutoscale.controlAvailable) {
      return [];
    }
    const { plan: removePlan, planHash } = planSwarmAutoscaleRemove(existingAutoscale, {
      app: plan.app.name,
      environment: plan.environment?.name ?? "prod",
    });
    const timer = `opscrew-swarm-autoscale@${plan.app.name}`;
    return [
      {
        what: `the autoscaler (${timer}.timer)`,
        request: {
          kind: "host-apply",
          planHash,
          title: `Remove Own Swarm autoscaler (${timer})`,
          details: `Stop and remove systemd timer, drop-in, recipe, and forced-command key for ${plan.app.name}.`,
          allowDestroy: true,
          confirmPhrase: removePlan.confirmPhrase,
        },
        action: `remove Own Swarm autoscaler ${timer}`,
        removes: [onOwnServer("systemd_timer", timer)],
        apply: () =>
          applySwarmAutoscalePlan(session.remote, removePlan, {
            approvedHash: planHash,
            confirmPhrase: removePlan.confirmPhrase,
            allowDestroy: true,
          }),
      },
    ];
  };

  // T11313 (FR-11318): inspect shared Swarm add-on users before removing the app stack so we
  // know which add-ons this app used and never remove any stack still used by another app.
  const existingAddonStacks = SWARM_ADDON_NAMES.filter((addon) =>
    facts.stacks.some((s) => s.name === swarmAddonStackName(addon)),
  );
  const initialAddonState =
    existingAddonStacks.length > 0
      ? await inspectSwarmAddonState(session.remote)
      : {
          users: {} as Record<string, string[]>,
          managedStacks: {} as Record<string, SwarmAddonLiveMeta>,
          secrets: {} as Record<string, string[]>,
        };
  const initialAddonUsers = initialAddonState.users;

  const unusedAddonRemovals = (): BesideRemoval[] =>
    existingAddonStacks.flatMap((addon) => {
      const users = initialAddonUsers[addon] ?? [];
      // L2: never remove a stack named `opscrew-<addon>` that lacks OpsCrew's managed add-on marker,
      // nor one that this app didn't use and its project doesn't own: its app may not be deployed yet.
      const live = initialAddonState.managedStacks[swarmAddonStackName(addon)];
      if (live?.addon !== addon) return [];
      if (!isItsSwarmAddon(live, { own: stackName, users })) return [];
      const addonPlan = planSwarmAddonRemove(facts, {
        addon,
        ownerStack: stackName,
        users,
        managedStacks: initialAddonState.managedStacks,
        liveSecretNames: initialAddonState.secrets[addon] ?? [],
        notes: swarmAddonRemovalNotes(live, stackName),
      });
      const name = addonPlan.stackName;
      if (addonPlan.action === "keep") {
        deps.reporter.info(
          `Keeping Swarm add-on stack "${name}" because ${addonPlan.usedBy.join(", ")} still uses it.`,
        );
        return [];
      }
      const planHash = swarmAddonPlanHash(addonPlan);
      return [
        {
          what: `the add-on stack ${name}`,
          request: {
            kind: "host-apply",
            planHash,
            title: `Remove unused Swarm add-on stack "${name}"`,
            details: [
              `Remove add-on stack ${name} (no other app on this Swarm uses it).`,
              ...(addonPlan.action === "remove" && addonPlan.secretNames !== undefined
                ? [`Its Swarm secrets, removed: ${addonPlan.secretNames.join(", ")}`]
                : []),
              ...swarmAddonSharing(addonPlan.action === "remove" ? addonPlan : {}),
            ].join("\n"),
            allowDestroy: true,
            confirmPhrase: name,
          },
          action: `remove Swarm add-on stack "${name}"`,
          removes: [onOwnServer("docker_swarm_stack", name)],
          apply: async () => {
            const { leftSecrets } = await applySwarmAddonPlan(session.remote, addonPlan, {
              approvedHash: planHash,
              allowDestroy: true,
              confirmStackName: name,
            });
            if (leftSecrets.length > 0) deps.reporter.warn(swarmSecretsLeftText(name, leftSecrets));
          },
        },
      ];
    });

  // Read and planned before anything changes: a read that fails stops here.
  const beside = [
    ...(await scheduleRemoval()),
    ...(await autoscaleRemoval()),
    ...unusedAddonRemovals(),
  ];
  /** What stays on the manager because its removal wasn't approved. */
  const left: string[] = [];
  /** Asks for each removal beside the app's stack; the approved ones, with their approvals. */
  const approveBeside = async () => {
    const approved: { removal: BesideRemoval; approval: ApprovalRecord }[] = [];
    for (const removal of beside) {
      const approval = await deps.approvals.request(removal.request);
      if (approval.approved) {
        approved.push({ removal, approval });
        continue;
      }
      deps.reporter.warn(
        `The removal of ${removal.what} was not approved${refusalReason(approval)}, so it stays on your server. Run \`opscrew destroy\` again to be asked again.`,
      );
      left.push(
        `On your server, ${removal.what}: the removal was not approved. \`opscrew destroy\` asks again.`,
      );
    }
    return approved;
  };
  const removeBeside = async ({ request, action, apply }: BesideRemoval) => {
    await apply();
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `${action} (${request.planHash.slice(0, 12)})`,
      target: "own server",
      decision: "allow",
    });
  };

  const pin = await readOwnSwarmPin(deps.paths);
  const existing = facts.stacks.find((s) => s.name === stackName);
  const bucketAt = providerBucket(plan);
  const deleteData = options.deleteData === true;
  let bucket: BucketDeletion | undefined;
  let bucketDeleted: BucketDeleted | undefined;
  const scope = {
    deps,
    provider: "own" as const,
    app: plan.app.name,
    command: "opscrew destroy",
    what: "teardown",
    phase: "provision" as const,
    ...(options.services?.objectStorage === undefined
      ? {}
      : { objectStorage: options.services.objectStorage }),
  };
  if (deleteData && bucketAt !== undefined) {
    const setup = await existingStateEngine(deps, plan, {
      command: "opscrew destroy --delete-data",
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      ...(options.services === undefined ? {} : { services: options.services }),
    });
    bucket = await planBucketDeletion(scope, plan, setup);
    if (bucket !== undefined) deps.reporter.warn(bucketDeletionWarning(bucket));
  } else if (!deleteData && bucketAt !== undefined) {
    deps.reporter.info(bucketStays(bucketAt));
  }
  // What can't be read says nothing, and stops no teardown.
  const half = await halfRestoredParts(session.remote, plan.app.name).catch(() => undefined);
  const remainingWithBucket = (deleted: boolean) => {
    const kept = deleted ? undefined : bucketKept(plan);
    return [
      SWARM_SERVER_STAYS,
      ...left,
      ...(half === undefined ? [] : [halfRestoredStays(plan.app.name, half)]),
      ...(kept === undefined ? [] : [kept]),
      ...(bucketDeleted?.stillListed === undefined ? [] : [bucketDeleted.stillListed.remaining]),
    ];
  };
  const githubStays = await staysOnGitHub(deps, plan);
  const record = (approvals: ApprovalRecord[]) =>
    recordTeardown(deps, plan, approvals, {
      summary: "app removed from your Docker Swarm",
      forgetAddress: false,
    });
  /** `--plan-only`: shows every plan with the hash and the name that approve it, then stops. */
  const showPlans = async (app: ApprovalRequest | undefined): Promise<never> => {
    try {
      const requests = [...(app === undefined ? [] : [app]), ...beside.map((one) => one.request)];
      for (const request of requests) await deps.approvals.request(request);
      await destroyOwnSwarmCloudflareAccess(deps, plan, options);
      await options.confirm?.({
        name: stackName,
        confirmPrompt:
          "`opscrew destroy` in a terminal asks for each plan above with the name that it shows.",
        provider: "own",
        deleteProtection: false,
        resources: bucket?.summary.changes ?? [],
        snapshot: false,
        hostSteps: requests.map(({ title }) => title),
      });
    } finally {
      if (bucket !== undefined) await discardBucketDeletion(bucket);
    }
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      "Stopped after showing the plans (--plan-only). Nothing was changed.",
    );
  };
  if (existing === undefined) {
    if (options.planOnly === true) return showPlans(undefined);
    // S3: even when the Swarm stack is already gone, clean up any remaining snapshot/drill timers
    // and any unused Swarm add-on stacks that belonged only to this app.
    const approvedBeside = await approveBeside();
    if (beside.length > 0 && approvedBeside.length === 0) {
      if (bucket !== undefined) await discardBucketDeletion(bucket);
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Swarm stack "${stackName}" is already absent, and removing what is left of it was not approved. Nothing was changed.`,
        { hint: "Run `opscrew destroy` again and type the name that each plan shows." },
      );
    }
    for (const { removal } of approvedBeside) await removeBeside(removal);
    await forgetSwarmSnapshotRun(session.remote, plan.app.name);
    try {
      if (bucket !== undefined) {
        bucketDeleted = await deleteBucket(bucket, {
          ...(options.services?.sleep === undefined ? {} : { sleep: options.services.sleep }),
        });
      }
    } finally {
      if (bucket !== undefined) await discardBucketDeletion(bucket);
    }
    const cf = await destroyOwnSwarmCloudflareAccess(deps, plan, options);
    const approvals = [
      ...approvedBeside.map(({ approval }) => approval),
      ...cf.approvals,
      ...(bucketDeleted === undefined ? [] : [bucketDeleted.approval]),
    ];
    if (hasDeployment(plan)) await record(approvals);
    await removeOwnSwarmPin(deps.paths);
    deps.reporter.info(`Swarm stack "${stackName}" is already absent on the manager.`);
    const remaining = [...remainingWithBucket(bucketDeleted !== undefined), ...githubStays];
    if (bucketDeleted?.stillListed !== undefined) throw bucketDeleted.stillListed.error;
    return {
      destroyed: [
        ...(pin !== undefined
          ? [
              {
                address: "own_swarm_pin.local",
                action: "delete" as const,
                type: "own_swarm_pin",
                name: "local",
                provider: "own",
              },
            ]
          : []),
        ...approvedBeside.flatMap(({ removal }) => removal.removes),
        ...(bucketDeleted !== undefined && bucket !== undefined ? bucket.summary.changes : []),
        ...cf.destroyed,
      ],
      secretsRemoved: [],
      remaining,
    };
  }

  const removePlan = planSwarmRemove(facts, {
    app: plan.app.name,
    ownedByOpsCrew: pin !== undefined,
  });
  if (removePlan.findings.length > 0) {
    if (bucket !== undefined) await discardBucketDeletion(bucket);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot remove Swarm stack "${stackName}": ${removePlan.findings.map((f) => f.message).join(" ")}`,
      { hint: removePlan.findings.map((f) => f.hint).join(" ") },
    );
  }

  const hash = swarmPlanHash(removePlan);
  const request: ApprovalRequest = {
    kind: "host-apply",
    planHash: hash,
    title: `Remove Docker Swarm stack "${stackName}" from your own Swarm manager`,
    details: [
      `Stack to remove: ${stackName} (${existing.services} service${existing.services === 1 ? "" : "s"})`,
      `Cluster ID: ${removePlan.clusterId}`,
      `Stack file removed: ${removePlan.stackFilePath}`,
      "",
      SWARM_SERVER_STAYS,
    ].join("\n"),
    allowDestroy: true,
    confirmPhrase: stackName,
  };
  if (options.planOnly === true) return showPlans(request);
  const decision = await deps.approvals.request(request);
  if (!decision.approved) {
    if (bucket !== undefined) await discardBucketDeletion(bucket);
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      `Removing Swarm stack "${stackName}" was not approved with typed confirmation "${stackName}". Nothing was changed.`,
      { hint: `Run \`opscrew destroy\` again and confirm by typing ${stackName}.` },
    );
  }

  const approvedBeside = await approveBeside();
  try {
    if (bucket?.bucket.provider === "r2") {
      bucketDeleted = await deleteBucket(bucket);
    }

    deps.reporter.step(`Removing Swarm stack "${stackName}"`);
    await applySwarmPlan(session.remote, removePlan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmStackName: stackName,
    });
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `remove Swarm stack "${stackName}" (${hash.slice(0, 12)})`,
      target: "own server",
      decision: "allow",
    });
    for (const { removal } of approvedBeside) await removeBeside(removal);

    if (bucket !== undefined && bucket.bucket.provider !== "r2") {
      bucketDeleted = await deleteBucket(bucket, {
        ...(options.services?.sleep === undefined ? {} : { sleep: options.services.sleep }),
      });
    }
  } finally {
    if (bucket !== undefined) await discardBucketDeletion(bucket);
  }

  const cf = await destroyOwnSwarmCloudflareAccess(deps, plan, options);
  await record([
    decision,
    ...approvedBeside.map(({ approval }) => approval),
    ...cf.approvals,
    ...(bucketDeleted === undefined ? [] : [bucketDeleted.approval]),
  ]);
  await removeOwnSwarmPin(deps.paths);
  const remaining = [...remainingWithBucket(bucketDeleted !== undefined), ...githubStays];
  deps.reporter.success(`Removed Swarm stack "${stackName}".`);
  deps.reporter.info(["What remains:", ...remaining.map((item) => `  - ${item}`)].join("\n"));
  if (bucketDeleted?.stillListed !== undefined) throw bucketDeleted.stillListed.error;

  const destroyed: ResourceChange[] = [
    {
      address: `docker_swarm_stack.${stackName}`,
      action: "delete",
      type: "docker_swarm_stack",
      name: stackName,
      provider: "own",
    },
    {
      address: `swarm_stack_files.${removePlan.stackFilePath}`,
      action: "delete",
      type: "swarm_stack_files",
      name: removePlan.stackFilePath,
      provider: "own",
    },
    ...(pin !== undefined
      ? [
          {
            address: "own_swarm_pin.local",
            action: "delete" as const,
            type: "own_swarm_pin",
            name: "local",
            provider: "own",
          },
        ]
      : []),
    ...(bucketDeleted !== undefined && bucket !== undefined ? bucket.summary.changes : []),
    ...approvedBeside.flatMap(({ removal }) => removal.removes),
    ...cf.destroyed,
  ];

  return {
    destroyed,
    secretsRemoved: [],
    remaining,
    stackPlan: hash,
  };
}
