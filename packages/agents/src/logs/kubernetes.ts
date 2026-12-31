import {
  type K8sResource,
  OPSCREW_COMPONENT_LABEL,
  readPodLogs,
  selectComponentPods,
  streamPodLogs,
} from "@opscrew/connector-kubernetes";
import { askedFor, type ContainerLogLine, withoutCutStart } from "@opscrew/connector-portainer";
import { OpsCrewError } from "@opscrew/core";
import { K8S_LABELS, kubernetesTarget, sanitizeK8sName } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { gameServices } from "../provision/docker-first-password";
import { type KubernetesServices, resolveK8sClient } from "../provision/kubernetes-client";
import { parseSince } from "./commands";
import {
  gameLineText,
  type LogLine,
  type LogRead,
  lineMasker,
  logRead,
  maskedLines,
} from "./lines";

/** Options for {@link kubernetesLogs}. */
export interface KubernetesLogOptions {
  /** Component selector: `app`/`web` (default), `worker` (or worker name), `cron` (or cron name), `release`, or `tunnel`. */
  service?: string;
  /** `--previous`: read logs from the previously terminated container instance (e.g. after CrashLoopBackOff). */
  previous?: boolean;
  /** `--follow`: stream live log lines until `signal` aborts. */
  follow?: boolean;
  /** `--tail`: number of latest lines to return. */
  tail: number;
  /** `--since`: duration string (`30s`, `15m`, `2h`, `3d`). */
  since?: string;
  /** Stops a live follow stream. */
  signal?: AbortSignal;
  /** Injectable test client/transport. */
  kubernetes?: KubernetesServices;
}

interface ResolvedComponent {
  readonly component: "web" | "worker" | "cron" | "release" | "tunnel";
  readonly processName?: string;
  readonly label: string;
}

/** Resolves a `--service` flag to a Kubernetes component selector. */
function resolveKubernetesComponent(plan: DeployPlan, raw?: string): ResolvedComponent {
  const value = (raw ?? "web").trim().toLowerCase();
  if (value === "" || value === "app" || value === "web") {
    return { component: "web", label: "web" };
  }
  if (value === "worker") return { component: "worker", label: "worker" };
  if (value === "cron") return { component: "cron", label: "cron" };
  if (value === "release") return { component: "release", label: "release" };
  if (value === "tunnel" || value === "cloudflared") {
    return { component: "tunnel", label: "tunnel" };
  }

  const worker = plan.processes.workers.find((w) => w.name.toLowerCase() === value);
  if (worker !== undefined) {
    return { component: "worker", processName: sanitizeK8sName(worker.name), label: worker.name };
  }
  const cron = plan.processes.cron.find((c) => c.name.toLowerCase() === value);
  if (cron !== undefined) {
    return { component: "cron", processName: sanitizeK8sName(cron.name), label: cron.name };
  }

  const known = [
    "web",
    "worker",
    "cron",
    "release",
    ...(kubernetesTarget(plan).tunnel === "cloudflare" ? ["tunnel"] : []),
    ...plan.processes.workers.map((w) => w.name),
    ...plan.processes.cron.map((c) => c.name),
  ];
  throw new OpsCrewError(
    "INVALID_INPUT",
    `"${raw}" is not a Kubernetes component of ${plan.app.name}.`,
    { hint: `Choose one of: ${[...new Set(known)].join(", ")}.` },
  );
}

const K8S_LOG_LINE_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s?(.*)$/;

/** A pod's line: a container's, never one of the edge. */
type PodLogLine = LogLine & Pick<ContainerLogLine, "stream">;

function parseK8sLogLine(raw: string, serviceLabel: string, fallbackTime: string): PodLogLine {
  const match = K8S_LOG_LINE_RE.exec(raw);
  if (match !== null) {
    return {
      time: match[1] as string,
      service: serviceLabel,
      stream: "stdout",
      text: match[2] ?? "",
    };
  }
  return {
    time: fallbackTime,
    service: serviceLabel,
    stream: "stdout",
    text: raw,
  };
}

/** The bytes of every entry of a long line but its last, as the container runtime writes them. */
const ENTRY_BYTES = 16_384;

/**
 * One pod's lines, without those whose start `tailLines: <asked>` may have cut off: it counts the
 * runtime's entries, and a long line is several.
 */
function wholeLines(lines: readonly PodLogLine[], asked: number): PodLogLine[] {
  const entries = lines.map(({ time, stream, text }) => {
    const parts = Math.ceil(Buffer.byteLength(text) / ENTRY_BYTES);
    return { time, stream, line: text, ...(parts > 1 && { parts }) };
  });
  const service = lines[0]?.service ?? "";
  return withoutCutStart(entries, asked).map(({ time, stream, line }) => ({
    time,
    service,
    stream,
    text: line,
  }));
}

function filterByProcess(
  pods: readonly K8sResource[],
  processName: string | undefined,
): K8sResource[] {
  if (processName === undefined) return [...pods];
  return pods.filter(
    (pod) =>
      pod.metadata.labels?.[K8S_LABELS.process] === processName ||
      pod.metadata.name.includes(processName),
  );
}

/**
 * Read-only Kubernetes pod logs for `opscrew logs` and MCP `opscrew_logs` (`FR-11109`).
 * Selects pods by `opscrew.dev/app` + component, supports `previous`, `follow`, `tail`, and
 * `since`, and redacts every line through `deps.redactor`.
 */
export async function kubernetesLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: KubernetesLogOptions,
): Promise<LogRead> {
  const target = kubernetesTarget(plan);
  const resolved = resolveKubernetesComponent(plan, options.service);
  const sinceSeconds = options.since === undefined ? undefined : parseSince(options.since);
  const { client } = await resolveK8sClient(deps, plan, options.kubernetes);

  deps.reporter.step(
    `Reading logs for ${resolved.label} in namespace "${target.namespace}" (read-only)`,
  );
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "read Kubernetes pod logs (read-only)",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} component=${resolved.component}${options.previous === true ? " previous=true" : ""}${options.follow === true ? " follow=true" : ""}`,
  });

  const allPods = await selectComponentPods(client, target.namespace, {
    app: plan.app.name,
    environment: deps.paths.environment,
    component: resolved.component,
  });
  const pods = filterByProcess(allPods, resolved.processName);
  if (pods.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `No pods found for component "${resolved.label}" in namespace "${target.namespace}" (selector ${OPSCREW_COMPONENT_LABEL}=${resolved.component}).`,
      { hint: "Run `opscrew status` to inspect running pods and events in this namespace." },
    );
  }

  // Every component but the tunnel runs the app's image.
  const games = await gameServices(deps, plan);
  const part = resolved.component === "tunnel" ? "tunnel" : "app";
  const shown = <T extends LogLine>(line: T): T => ({
    ...line,
    text: gameLineText(games, part, line.text),
  });
  const fallbackTime = deps.clock.now().toISOString();
  const logOpts = {
    ...(options.previous === true && { previous: true }),
    tailLines: askedFor(options.tail),
    ...(sinceSeconds !== undefined && { sinceSeconds }),
    timestamps: true,
    ...(options.signal !== undefined && { signal: options.signal }),
  };

  const collected: LogLine[] = [];
  for (const pod of pods) {
    const rawText = await readPodLogs(client, target.namespace, pod.metadata.name, logOpts);
    const serviceLabel = pods.length > 1 ? pod.metadata.name : resolved.label;
    const read = rawText
      .split(/\r?\n/)
      .filter((line) => line !== "")
      .map((line) => parseK8sLogLine(line, serviceLabel, fallbackTime));
    collected.push(...wholeLines(read, logOpts.tailLines).map(shown));
  }
  collected.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  const bounded = collected.slice(-options.tail);
  const oldest = bounded[0]?.time;
  const range =
    oldest !== undefined
      ? `The oldest line here is from ${formatUtc(oldest)}.`
      : options.since !== undefined
        ? `No lines in the last ${options.since}.`
        : "No lines yet.";
  const first = deps.redactor.redact(
    `${range} Reading ${options.previous === true ? "previous container " : ""}logs from ${pods.length} pod${pods.length === 1 ? "" : "s"} in Kubernetes namespace "${target.namespace}".`,
  );

  if (options.follow !== true) {
    return logRead(first, maskedLines(bounded, deps.redactor.redact));
  }

  const mask = lineMasker(deps.redactor.redact);
  const follow = async (push: (entry: LogLine) => void, signal: AbortSignal) => {
    await Promise.all(
      pods.map(async (pod) => {
        const serviceLabel = pods.length > 1 ? pod.metadata.name : resolved.label;
        const stream = streamPodLogs(client, target.namespace, pod.metadata.name, {
          ...(options.previous === true && { previous: true }),
          tailLines: 0,
          timestamps: true,
          signal,
        });
        for await (const rawLine of stream) {
          if (signal.aborted) return;
          if (rawLine === "") continue;
          const now = deps.clock.now().toISOString();
          push(mask(shown(parseK8sLogLine(rawLine, serviceLabel, now))));
        }
      }),
    );
  };

  return logRead(first, maskedLines(bounded, deps.redactor.redact), follow, options.signal);
}
