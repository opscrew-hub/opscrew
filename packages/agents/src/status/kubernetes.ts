import {
  type K8sClient,
  type NamespaceStatusSnapshot,
  observeNamespaceStatus,
} from "@opscrew/connector-kubernetes";
import { errorText, isUserFacingError, listText, shortAgeRecipient } from "@opscrew/core";
import {
  k8sOffsiteSecretName,
  kubernetesTarget,
  PORTAINER_OFFSITE_VARIABLES,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { resolveK8sClient } from "../provision/kubernetes-client";
import { decodedSecret } from "../provision/kubernetes-values";
import { leftRotation, leftRotationText } from "../rotate/kubernetes-left";
import { readPendingRotation, rotateCommand, rotationBegan } from "../rotate/values-pending";
import { knownRecipients } from "../secrets/store";
import { hasDeployment } from "../shared";
import { clusterSnapshotStatus } from "../snapshot/kubernetes";
import { newestClusterCopy } from "../snapshot/list";
import { clusterPauseReport, type DeployState } from "./deploys";
import { clusterDrillStatus } from "./kubernetes-drill";
import { awaitsFirstImage, HELD_TEXT, kubernetesHealth } from "./kubernetes-health";
import type { ComponentStatusOptions } from "./run";

/**
 * The databases of the plan in the namespace, and the volumes of ones it dropped. A problem comes
 * with what to check.
 */
function databaseLines(plan: DeployPlan, { databases }: NamespaceStatusSnapshot): string[] {
  const planned = kubernetesDatabases(plan);
  if (databases === undefined) {
    return planned.length === 0
      ? []
      : [
          "  Databases: OpsCrew's login may not see them in this namespace yet. `opscrew provision` says what the cluster's admin has to run.",
        ];
  }
  const missing = planned.filter(
    ({ name }) => !databases.some(({ database, state }) => database === name && state !== "kept"),
  );
  if (databases.length === 0 && missing.length === 0) return [];
  return [
    "  Databases:",
    ...missing.map(
      ({ name }) => `    ! ${name}: isn't in the namespace. \`opscrew provision\` starts it.`,
    ),
    ...databases.flatMap(({ database, name, state, image, node, problem, volume }) => {
      const size = volume?.size === undefined ? "" : ` of ${volume.size}`;
      if (state === "kept") {
        // The line above says what starts it.
        if (missing.some((service) => service.name === database)) {
          return [`      Its volume ${name}${size} is there, with its data.`];
        }
        return [
          `    ${database}: stopped; the plan doesn't have it. Its volume ${name}${size} stays, with its data. Put it back in the plan and run \`opscrew provision\` to use it again.`,
        ];
      }
      const facts = [
        ...(volume === undefined
          ? []
          : [
              `volume ${name}${size}${volume.storageClassName === undefined ? "" : ` (class ${volume.storageClassName})`}`,
            ]),
        ...(node === undefined ? [] : [`node ${node}`]),
        ...(image === undefined ? [] : [`image ${image}`]),
      ].join(", ");
      const detail = problem?.detail === undefined ? "" : ` (${problem.detail})`;
      return [
        `    ${problem === undefined ? "" : "! "}${database}: ${problem === undefined ? "ready" : `${problem.text}${detail}`}; ${facts}`,
        ...(problem?.hint === undefined ? [] : [`      ${problem.hint}`]),
      ];
    }),
  ];
}

/** Formats a {@link NamespaceStatusSnapshot} into plain-English lines (all redacted). */
export function formatKubernetesStatusLines(
  plan: DeployPlan,
  snapshot: NamespaceStatusSnapshot,
): string[] {
  const target = kubernetesTarget(plan);
  const lines: string[] = [`Kubernetes namespace "${snapshot.namespace}" (${target.clusterKind}):`];
  // The health below says it too.
  if (snapshot.held === true && plan.app.healthCheck === undefined) lines.push(`  ! ${HELD_TEXT}`);
  if (snapshot.deployments.length > 0) {
    if (plan.app.healthCheck !== undefined) {
      const names = kubernetesDatabases(plan).map(({ name }) => name);
      const { facts, problems } = kubernetesHealth(snapshot, names);
      lines.push(
        `  Health: ${problems.length === 0 ? "good" : "not good"}. The app has no web process, so OpsCrew judges it by its ready pods and the last run of its CronJobs, not by an address.`,
        ...problems.map((problem) => `    ! ${problem}`),
        ...facts.map((fact) => `    ${fact}`),
      );
    } else if (awaitsFirstImage(snapshot)) {
      lines.push(
        "  Waiting for the first deploy: the pods start once OpsCrew's workflow has built the app's first image. Merge the pull request `opscrew provision` opened.",
      );
    }
  }

  // Deployments
  if (snapshot.deployments.length === 0) {
    lines.push("  Deployments: none found yet (`opscrew provision` creates them).");
  } else {
    lines.push("  Deployments:");
    for (const dep of snapshot.deployments) {
      const genSync =
        dep.observedGeneration >= dep.generation
          ? `gen ${dep.generation}`
          : `gen ${dep.observedGeneration}/${dep.generation} (rolling)`;
      const conds = dep.conditions
        .map((c) => `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ""}`)
        .join(", ");
      const images = Object.entries(dep.containerImages)
        .map(([name, img]) => `${name}=${img}`)
        .join(", ");
      lines.push(
        `    ${dep.name}: ${dep.readyReplicas}/${dep.desiredReplicas} ready, ${dep.availableReplicas} available (${genSync})${conds ? ` [${conds}]` : ""}`,
      );
      if (images !== "") lines.push(`      images: ${images}`);
    }
  }

  // Pods (including waiting/terminated reasons such as CrashLoopBackOff, ImagePullBackOff, OOMKilled)
  // The pods of scheduled drills that have ended are their history, which has lines of its own.
  const pods = snapshot.pods.filter(
    ({ component = "", phase }) =>
      !(component.startsWith("drill-") && ["Succeeded", "Failed"].includes(phase)),
  );
  if (pods.length > 0) {
    lines.push("  Pods:");
    for (const pod of pods) {
      const reasons: string[] = [];
      if (pod.waitingReasons.length > 0) {
        reasons.push(`waiting: ${pod.waitingReasons.join(", ")}`);
      }
      if (pod.terminatedReasons.length > 0) {
        reasons.push(
          `terminated: ${pod.terminatedReasons
            .map(
              (t) =>
                `${t.container}=${t.reason}${t.exitCode !== undefined ? ` (exit ${t.exitCode})` : ""}`,
            )
            .join(", ")}`,
        );
      }
      const suffix = reasons.length > 0 ? ` — ${reasons.join("; ")}` : "";
      lines.push(
        `    ${pod.name} (${pod.component ?? "workload"}): ${pod.phase}, ${pod.ready ? "ready" : "not ready"}, ${pod.restarts} restart${pod.restarts === 1 ? "" : "s"}${suffix}`,
      );
    }
  }

  lines.push(...databaseLines(plan, snapshot));

  // HorizontalPodAutoscalers
  if (snapshot.hpas.length > 0) {
    lines.push("  HorizontalPodAutoscalers:");
    for (const hpa of snapshot.hpas) {
      const bounds =
        hpa.minReplicas !== undefined && hpa.maxReplicas !== undefined
          ? ` (bounds ${hpa.minReplicas}..${hpa.maxReplicas})`
          : "";
      const conds = hpa.conditions
        .filter((c) => c.status !== "True")
        .map((c) => `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ""}`)
        .join(", ");
      lines.push(
        `    ${hpa.name}: ${hpa.currentReplicas} current / ${hpa.desiredReplicas} desired${bounds}${conds ? ` [${conds}]` : ""}`,
      );
    }
  }

  // CronJobs
  if (snapshot.cronJobs.length > 0) {
    lines.push("  CronJobs:");
    for (const cj of snapshot.cronJobs) {
      const tz = cj.timeZone !== undefined ? ` (${cj.timeZone})` : "";
      const lastSched = cj.lastScheduleTime ?? "never";
      const lastOk = cj.lastSuccessfulTime ?? "never";
      lines.push(
        `    ${cj.name} [${cj.schedule}${tz}]: ${cj.suspend ? "suspended" : "active"}, running=${cj.activeCount}, lastSchedule=${lastSched}, lastSuccess=${lastOk}`,
      );
    }
  }

  // Warning Events
  if (snapshot.warningEvents.length > 0) {
    lines.push("  Warning events:");
    for (const ev of snapshot.warningEvents) {
      const when = ev.lastTimestamp !== undefined ? ` (${ev.lastTimestamp})` : "";
      lines.push(`    ! ${ev.involvedObject} [${ev.reason} x${ev.count}]${when}: ${ev.message}`);
    }
  }

  return lines;
}

/**
 * Warns when the cluster encrypts its snapshots to another key than the recovery copy's, as it does
 * after `opscrew rotate recovery-key` until the next provision.
 */
export async function copyKeyLines(
  { paths }: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  client: K8sClient,
  flags: string,
): Promise<string[]> {
  const name = k8sOffsiteSecretName(plan);
  if (name === undefined) return [];
  // A key list that can't be read is the recovery copy's to report.
  const ours = (await knownRecipients(paths).catch(() => undefined))?.[0];
  const { namespace } = kubernetesTarget(plan);
  const secret = await client.getResource(namespace, { apiVersion: "v1", kind: "Secret", name });
  const theirs = decodedSecret(secret)?.[PORTAINER_OFFSITE_VARIABLES.recipient];
  if (ours === undefined || theirs === undefined || theirs === ours) return [];
  return [
    `Warning: the cluster encrypts the app's snapshots to the age key ${shortAgeRecipient(theirs)}, and its recovery copy goes to ${shortAgeRecipient(ours)}. Run \`opscrew provision${flags}\` to give the cluster that one too. Keep the key of ${shortAgeRecipient(theirs)}: the snapshots made until then open only with it.`,
  ];
}

/** That a rotation of a database's password is unfinished: this computer's, or another's. */
export async function rotationLines(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: DeployPlan,
  client: K8sClient,
  flags: string,
): Promise<string[]> {
  const ours = await readPendingRotation(deps);
  if (ours !== undefined && rotationBegan(ours)) {
    const command = rotateCommand(ours.names, flags);
    return [
      `Warning: the rotation of ${listText(ours.names)} is unfinished, and the app's pods may not be able to log in. \`${command}\` finishes it, and \`${command} --undo\` puts the old values back.`,
    ];
  }
  const left = await leftRotation(client, plan, deps.paths.environment);
  if (left === undefined) return [];
  const { said, hint } = leftRotationText(plan, left, flags);
  return [`Warning: ${said}. ${hint}`];
}

/**
 * Read-only Kubernetes namespace status report for `opscrew status` and MCP `opscrew_status`
 * (`FR-11109`). Reports Deployments, Pods (with waiting/terminated reasons), databases with their
 * volume and node, HPAs, CronJobs, Warning events, and whether a rollback paused the app's deploys.
 */
export async function kubernetesStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions = {},
): Promise<{ lines: string[]; kubernetes?: NamespaceStatusSnapshot; deploys?: DeployState }> {
  const target = kubernetesTarget(plan);
  deps.reporter.step(`Reading Kubernetes workloads in namespace "${target.namespace}" (read-only)`);
  try {
    const { client } = await resolveK8sClient(deps, plan, options.services?.kubernetes);
    const snapshot = await observeNamespaceStatus(
      client,
      target.namespace,
      { app: plan.app.name, environment: deps.paths.environment },
      () => deps.clock.now().getTime(),
    );
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "observe Kubernetes namespace status (read-only)",
      target: "kubernetes",
      decision: "allow",
      detail: `namespace=${target.namespace} deployments=${snapshot.deployments.length} pods=${snapshot.pods.length}`,
    });
    const lines = formatKubernetesStatusLines(plan, snapshot).map((l) => deps.redactor.redact(l));
    const { environment, root, app } = deps.paths;
    const run = {
      deps,
      plan,
      environment,
      flags: await commandFlags(root, environment, app),
      services: {},
    };
    const copies = await clusterSnapshotStatus(run, client, () => newestClusterCopy(run));
    const drills = await clusterDrillStatus(run, client);
    lines.push(
      ...copies.lines,
      ...drills.lines,
      ...drills.warnings.map((text) => `Warning: ${text}`),
      ...(await copyKeyLines(deps, plan, client, run.flags)),
      ...(await rotationLines(deps, plan, client, run.flags)),
    );
    if (!hasDeployment(plan) || awaitsFirstImage(snapshot)) return { lines, kubernetes: snapshot };
    const image = snapshot.deployments
      .map(({ containerImages }) => containerImages.web)
      .find((ref) => ref !== undefined);
    const pause = await clusterPauseReport(deps, plan, options, image?.split("@")[1]);
    return {
      lines: [...lines, ...pause.lines],
      kubernetes: snapshot,
      ...(pause.deploys !== undefined && { deploys: pause.deploys }),
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      lines: [
        deps.redactor.redact(
          `OpsCrew could not read Kubernetes namespace "${target.namespace}". ${errorText(error)}`,
        ),
      ],
    };
  }
}
