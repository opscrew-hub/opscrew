/** What is wrong with a database's one Pod, in plain English (feature 125, D5, D11). */
import type { K8sResource } from "./types";

export interface PodProblem {
  /** OpsCrew's own words and Kubernetes' names, which any place may show. */
  readonly text: string;
  /** What the cluster or the database itself said, which may quote its log. Not redacted. */
  readonly detail?: string;
  /** What to do, when the general advice doesn't help. */
  readonly hint?: string;
  /** Waiting longer won't help. */
  readonly stuck: boolean;
}

/** `text`, with the cluster's own words after it. */
export const problemText = ({ text, detail }: PodProblem): string =>
  detail === undefined ? text : `${text} (${detail})`;

interface ContainerStatus {
  name?: string;
  ready?: boolean;
  image?: string;
  state?: {
    running?: object;
    waiting?: { reason?: string; message?: string };
  };
  lastState?: { terminated?: { exitCode?: number; reason?: string; message?: string } };
}

interface PodStatus {
  phase?: string;
  conditions?: { type?: string; status?: string; message?: string }[];
  initContainerStatuses?: ContainerStatus[];
  containerStatuses?: ContainerStatus[];
}

/** How much of a stopped container's log is quoted. */
const LOG_LINES = 3;
/** How long past its deadline a Pod may take to go before its node counts as lost. */
const LATE_MS = 60_000;

/** The node a Pod runs on, once it has one. */
export const podNode = (pod: K8sResource): string | undefined =>
  (pod.spec as { nodeName?: string } | undefined)?.nodeName;

/**
 * A Pod whose node no longer answers. The cluster then calls the Pod not ready, though the last
 * word from its node was that every container is, and the Pod it deletes never goes.
 */
export function lostNode(pod: K8sResource, now: number): PodProblem | undefined {
  const status = (pod.status ?? {}) as PodStatus;
  const containers = status.containerStatuses ?? [];
  const unanswered =
    status.phase === "Unknown" ||
    (containers.length > 0 &&
      containers.every(({ ready }) => ready === true) &&
      status.conditions?.some(({ type, status: is }) => type === "Ready" && is !== "True") ===
        true);
  const deadline = Date.parse(pod.metadata.deletionTimestamp ?? "");
  const late = Number.isFinite(deadline) && now - deadline > LATE_MS;
  const node = podNode(pod);
  if (node === undefined || (!unanswered && !late)) return undefined;
  const { name, namespace } = pod.metadata;
  return {
    text: "its node doesn't answer, so the cluster can't tell whether it still runs",
    detail: `node ${node}`,
    hint: `Look at the node with \`kubectl get node ${node}\` (the cluster's admin can), and at the Pod with \`kubectl describe pod ${name} -n ${namespace}\`. When the node comes back, the database goes on by itself, with its data. OpsCrew never deletes the Pod by force: if the node only lost its network, two databases would write to one volume and break the data. Only when you're certain that the node is off for good, have the cluster's admin remove it (\`kubectl delete node ${node}\`): the cluster then starts the database elsewhere, unless its volume is on that node's own disk. In that case the data is only in a snapshot.`,
    stuck: true,
  };
}

/** What is wrong with `pod`, or undefined. `now`: milliseconds since 1970. */
export function podProblem(pod: K8sResource, now: number): PodProblem | undefined {
  const lost = lostNode(pod, now);
  if (lost !== undefined) return lost;
  const status = (pod.status ?? {}) as PodStatus;
  for (const container of [
    ...(status.initContainerStatuses ?? []),
    ...(status.containerStatuses ?? []),
  ]) {
    const waiting = container.state?.waiting;
    const why = waiting?.message === undefined ? {} : { detail: waiting.message };
    switch (waiting?.reason) {
      case "ErrImagePull":
      case "ImagePullBackOff":
      case "InvalidImageName":
        return { text: `its image ${container.image} can't be pulled`, ...why, stuck: true };
      case "CreateContainerConfigError":
      case "CreateContainerError":
      case "RunContainerError":
        return { text: `its container "${container.name}" can't start`, ...why, stuck: true };
      case "CrashLoopBackOff": {
        const last = container.lastState?.terminated;
        const exit =
          last === undefined
            ? ""
            : last.reason === "OOMKilled"
              ? ", as it needs more memory than the plan gives it"
              : `, last with exit code ${last.exitCode}`;
        // The end of its log, which Kubernetes keeps for the containers that ask for it.
        const log = last?.message?.trim().split("\n").slice(-LOG_LINES).join("\n");
        return {
          text: `its container "${container.name}" keeps stopping${exit}`,
          ...(log ? { detail: log } : {}),
          stuck: true,
        };
      }
    }
  }
  const unscheduled = status.conditions?.find(
    (condition) => condition.type === "PodScheduled" && condition.status === "False",
  );
  if (unscheduled !== undefined) {
    return {
      text: "no node can take its Pod",
      detail: unscheduled.message ?? "the cluster gives no reason",
      hint: "If a node was drained (`kubectl get nodes` shows SchedulingDisabled) and the volume is on that node's own disk, the database waits for it: `kubectl uncordon <node>` lets it back. Otherwise the nodes have too little free memory or CPU for it.",
      stuck: false,
    };
  }
  const notReady = status.containerStatuses?.find((container) => container.ready === false);
  return notReady === undefined
    ? undefined
    : { text: `its container "${notReady.name}" runs but isn't ready`, stuck: false };
}
