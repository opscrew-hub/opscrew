/**
 * The parts of the app whose lines `logs` reads, by the name `--service` takes, each with its
 * containers' Compose project (or Swarm stack) and service.
 */
import { swarmStackName } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  EDGE_PROJECT,
  EDGE_PROXIES,
  edgeProxy,
  hasPreviewGate,
  linuxGsmService,
  localComposeProject,
  PREVIEW_GATE_RUNNER_SERVICE,
  portainerStackName,
  previewGateStackName,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  linuxGsmOf,
  type PlanService,
  webProcessOf,
} from "@opscrew/plan-schema";
import { componentServer, plannedComponents } from "../status/components";
import type { ContainersOf } from "./targets";

/** True when `plan` deploys to a Docker Swarm (Portainer or the user's own Swarm over SSH). */
export function isSwarmPlan(plan: Pick<DeployPlan, "target">): boolean {
  return (
    (plan.target.provider === "portainer" || plan.target.provider === "own") &&
    plan.target.swarm === true
  );
}

/** A part of the app whose lines `logs` reads: the name it shows, what it is, its containers or systemd unit. */
export interface LogPart extends ContainersOf {
  service: string;
  what: string;
  /** The server that runs it: `app`, or an extra server for a service placed there. */
  server: string;
  /** Native systemd unit name (e.g. `opscrew-gamesrv-<app>.service`) when not backed by Docker. */
  systemdUnit?: string;
  /**
   * True for Swarm one-shot services (`release`, `<service>-init`), added by a deploy of a plan
   * that needs them (`release` stays idle so its last output remains readable).
   */
  oneShot?: true;
  /** Said in the first line, after how far back the lines go. */
  note?: string;
}

/** The service whose lines `logs` shows without `--service`. */
export function defaultPart(plan: DeployPlan): string {
  return hasPreviewGate(plan) ? GATE_PARTS[0][0] : "app";
}

const PREVIEW_LINES = "`opscrew preview logs <n>` shows the lines of a preview.";

/** The services of the preview gate's stack (ADR 0026), what each is and what its lines say. */
const GATE_PARTS = [
  [
    "gate",
    "the preview gate",
    `These are GitHub's requests, taken or refused; \`--service ${PREVIEW_GATE_RUNNER_SERVICE}\` shows what came of them. ${PREVIEW_LINES}`,
  ],
  [
    PREVIEW_GATE_RUNNER_SERVICE,
    "the preview gate's runner",
    `This is what the gate did with the previews, for a request or by itself. ${PREVIEW_LINES}`,
  ],
  ["caddy", "the previews' edge (Caddy in the gate's stack)", PREVIEW_LINES],
  ["cloudflared", "the Cloudflare Tunnel connector", PREVIEW_LINES],
] as const;

/** An environment of previews behind a gate runs no app of its own: the gate's services. */
function gateParts(plan: DeployPlan): LogPart[] {
  return GATE_PARTS.map(([service, what, note]) => ({
    service,
    what: `${what} (${service})`,
    server: APP_SERVER,
    project: previewGateStackName(plan.app.name),
    composeService: service,
    note,
  }));
}

/** The Swarm one-shot `release` part of stack `stack`. */
function releasePart(stack: string): LogPart {
  return {
    service: "release",
    what: "the release command (release)",
    server: APP_SERVER,
    project: stack,
    composeService: "release",
    oneShot: true,
  };
}

/** The Swarm one-shot `<service>-init` part for an enabled backing service of stack `stack`. */
function serviceInitPart(stack: string, service: Pick<PlanService, "name" | "kind">): LogPart {
  const name = `${service.name}-init`;
  return {
    service: name,
    what: `${serviceSpec(service.kind).title} setup (${name})`,
    server: APP_SERVER,
    project: stack,
    composeService: name,
    oneShot: true,
  };
}

/**
 * The parts of the plan `logs` reads, by the name `--service` takes: the web process (`app`), each
 * enabled worker, cron job and service, the cron jobs' shared container/service (`cron`), the edge,
 * and on a Docker Swarm the one-shot `release` and `<service>-init` services when the plan uses
 * them.
 */
export function logParts(plan: DeployPlan): LogPart[] {
  const { provider } = plan.target;
  const swarm = isSwarmPlan(plan);
  const project = swarm
    ? swarmStackName(plan.app.name)
    : provider === "portainer"
      ? portainerStackName(plan)
      : provider === "localhost"
        ? localComposeProject(plan)
        : plan.app.name;
  if (hasPreviewGate(plan)) return gateParts(plan);
  const components: LogPart[] = plannedComponents(plan).map((component) => ({
    service: component.service,
    what: `${component.what} (${component.service})`,
    server: componentServer(plan, component.service),
    project,
    composeService: component.service,
  }));
  // Native LinuxGSM runs as a systemd unit outside Compose; expose it as `app` (the default
  // `--service`) so `opscrew logs` reads its journal even after a failed first start (#376).
  if (linuxGsmOf(plan) !== undefined) {
    const unit = linuxGsmService(plan);
    components.unshift({
      service: "app",
      what: `the LinuxGSM service (${unit})`,
      server: APP_SERVER,
      project,
      composeService: "app",
      systemdUnit: unit,
    });
  }
  const cronJobs = plan.processes.cron
    .filter((job) => job.enabled)
    .map((job) => ({
      service: job.name,
      what: `the cron job ${job.name}`,
      server: APP_SERVER,
      project,
      composeService: "cron",
      note: swarm
        ? "The cron jobs run in one service (cron), so these are the lines of every cron job."
        : "The cron jobs run in one container (cron), so these are the lines of every cron job.",
    }));
  if (swarm) {
    const oneShots: LogPart[] = [
      ...(plan.app.releaseCommand === undefined ? [] : [releasePart(project)]),
      ...plan.services
        .filter(
          (service) =>
            service.enabled &&
            (serviceSpec(service.kind).init?.({ plan, service, secretRef: () => "" }) ?? [])
              .length > 0,
        )
        .map((service) => serviceInitPart(project, service)),
    ];
    // Every Swarm web stack runs Caddy in the app's stack (`caddy` service).
    const edge: LogPart[] =
      webProcessOf(plan) === undefined
        ? []
        : [
            {
              service: "edge",
              what: "the edge (Caddy in the app's stack)",
              server: APP_SERVER,
              project,
              composeService: "caddy",
              note: "The edge is the Caddy in the app's stack, in front of the app.",
            },
          ];
    return [...components, ...cronJobs, ...oneShots, ...edge];
  }
  if (plan.target.provider === "portainer") {
    // Only web mode `caddy` puts a Caddy in the app's stack.
    if (plan.target.web.mode !== "caddy") return [...components, ...cronJobs];
    const caddy: LogPart = {
      service: "edge",
      what: "the edge (Caddy in the app's stack)",
      server: APP_SERVER,
      project,
      composeService: "caddy",
      note: "The edge is the Caddy in the app's stack, in front of the app.",
    };
    return [...components, ...cronJobs, caddy];
  }
  const proxy = EDGE_PROXIES[edgeProxy(plan)].label;
  const edge: LogPart = {
    service: "edge",
    what: `the edge (${proxy})`,
    server: APP_SERVER,
    project: EDGE_PROJECT,
    composeService: edgeProxy(plan),
    note:
      provider === "localhost"
        ? `The edge is this computer's shared proxy (${proxy}), in front of every OpsCrew app here, so its lines are of all of them.`
        : `The edge is the server's shared proxy (${proxy}), in front of every OpsCrew app on the server, so its lines are of all of them.`,
  };
  return [...components, ...cronJobs, edge];
}

/**
 * The part `name` names. On a Docker Swarm, also accepts `release` and `<service>-init` (for any
 * enabled backing service in the plan) by name so a user can inspect one-shot services added by a
 * deploy; if that service isn't on the Swarm right now, the read says so with the services that
 * are.
 * @throws OpsCrewError `INVALID_INPUT` for a name the plan has no part of, with the names it has.
 */
export function logPart(plan: DeployPlan, name: string): LogPart {
  const parts = logParts(plan);
  const part = parts.find((candidate) => candidate.service === name);
  if (part !== undefined) return part;
  if (isSwarmPlan(plan)) {
    const stack = swarmStackName(plan.app.name);
    if (name === "release") return releasePart(stack);
    if (name.endsWith("-init")) {
      const base = name.slice(0, -"-init".length);
      const backing = plan.services.find((service) => service.enabled && service.name === base);
      if (backing !== undefined) return serviceInitPart(stack, backing);
    }
  }
  const none =
    name === "edge" && plan.target.provider === "portainer" && !isSwarmPlan(plan)
      ? `The app's stack in your Portainer has no Caddy (its web mode is ${plan.target.web.mode}), so it has no edge lines.`
      : name === "edge" && isSwarmPlan(plan)
        ? "The app has no web process, so its Swarm stack has no Caddy (edge) lines."
        : `The app has no part named "${name}".`;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${none} --service takes ${listText(parts.map((p) => p.service))}.`,
    {
      hint: hasPreviewGate(plan)
        ? `Without --service, \`opscrew logs\` shows the preview gate's lines. ${PREVIEW_LINES}`
        : "Without --service, `opscrew logs` shows the web process's lines (app).",
    },
  );
}

/**
 * Maps the live service names of Swarm stack `stack` (`<stack>_<service>`) to the `--service`
 * names currently present on the Swarm, listing only names {@link logPart} accepts.
 */
export function presentSwarmParts(
  plan: DeployPlan,
  stack: string,
  serviceNames: readonly string[],
): string[] {
  const prefix = `${stack}_`;
  const live = new Set(
    serviceNames.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length)),
  );
  const parts = logParts(plan);
  const seen = new Set<string>();
  const names: string[] = [];
  for (const part of parts) {
    // Individual cron jobs share `cron`; list `cron` once rather than every job alias.
    if (part.composeService === "cron" && part.service !== "cron") continue;
    if (!live.has(part.composeService) || seen.has(part.service)) continue;
    seen.add(part.service);
    names.push(part.service);
  }
  // Include one-shot services accepted by name by `logPart` when they are live on the Swarm.
  if (live.has("release") && !seen.has("release")) {
    seen.add("release");
    names.push("release");
  }
  for (const service of plan.services) {
    if (!service.enabled) continue;
    const initName = `${service.name}-init`;
    if (live.has(initName) && !seen.has(initName)) {
      seen.add(initName);
      names.push(initName);
    }
  }
  return names;
}
