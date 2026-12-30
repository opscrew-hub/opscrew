import { isDeepStrictEqual } from "node:util";
import {
  inspectPreviewGate,
  opscrewNames,
  type PortainerClient,
  type PortainerFacts,
  type PortainerStackFacts,
  snapshotStepHint,
  valueFingerprint,
} from "@opscrew/connector-portainer";
import type { CheckResult, Severity } from "@opscrew/contracts";
import { exists, isUserFacingError, listText, toPosixRelative } from "@opscrew/core";
import {
  hasLogin,
  hasPreviewGate,
  hasSwarmCaddyCapabilities,
  isSwarmStatusService,
  PREVIEW_GATE_RUNNER_NETWORK,
  PREVIEW_GATE_RUNNER_SERVICE,
  type PreviewGatePlan,
  portainerDeployBranch,
  portainerSecretVariables,
  portainerTarget,
  previewGateDisclosure,
  previewGateStackName,
  SWARM_SCALER_MANAGED_MARKER,
  SWARM_STATUS_SERVICE,
  serviceSpec,
  swarmScalerStackName,
} from "@opscrew/iac-templates";
import {
  allPublicPortsOf,
  type DeployPlan,
  type PortainerDeployTarget,
  webProcessOf,
} from "@opscrew/plan-schema";
import { parse } from "yaml";
import type { PhaseDeps } from "../context";
import { PORTAINER_HOST_NOTE, portainerBackupsNote, portainerHasData } from "../design/portainer";
import { requirePreviewSwarm } from "../previews/gate-neighbours";
import { PORTAINER_TOKEN_VAR } from "../providers";
import {
  ensurePortainerValueKey,
  PortainerEnvironmentError,
  portainerValueKeyFile,
  requirePortainerConnection,
  requirePortainerToken,
} from "../provision/portainer";
import type { PortainerServices } from "../provision/types";
import { planWhere } from "../runners/words";
import {
  checkResult,
  editCheckText,
  inspectRecordedPortainer,
  type PortainerConnection,
  publishedPorts,
  readPortainerConnection,
  recordedStack,
  serverAddressesFile,
} from "../shared";

/** Said in the report and the terminal for `plan`'s app in the user's Portainer (FR-1015). */
export function portainerSecureNotes(plan: DeployPlan): string[] {
  if (hasPreviewGate(plan)) return [PORTAINER_HOST_NOTE, ...previewGateDisclosure(plan)];
  return [PORTAINER_HOST_NOTE, portainerBackupsNote(portainerHasData(plan))];
}

/** Why `opscrew secure` probes no port of the user's Portainer host. */
export const PORTAINER_PROBES_SKIPPED =
  "OpsCrew does not probe your Portainer host: it never changes the host and does not know its public address. `opscrew verify` checks the site from outside.";

const ROLE_LABEL = {
  app: "app stack",
  updater: "updater stack",
  "tunnel-connector": "Cloudflare connector stack",
  "preview-gate": "preview gate's stack",
} as const;

type Role = keyof typeof ROLE_LABEL;

/** The stacks the plan's redeploy mode needs. */
function rolesFor(target: PortainerDeployTarget): Exclude<Role, "preview-gate">[] {
  return ["app", target.redeploy === "updater" ? "updater" : "tunnel-connector"];
}

/** Whether OpsCrew's stack of `role` is in Portainer, running, and as OpsCrew left it. */
function stackState(
  role: Role,
  name: string,
  stack: PortainerStackFacts | undefined,
  flag: string,
): CheckResult {
  const id = `stack-${role}`;
  const title = `The ${ROLE_LABEL[role]} ${name} runs`;
  if (stack === undefined) {
    return checkResult(
      id,
      title,
      "high",
      "fail",
      `Portainer has no ${ROLE_LABEL[role]} ${name} that OpsCrew created (it was removed, or this token cannot see it).`,
      {
        remediation: `Run \`opscrew provision${flag}\`: its stack plan creates it again (you approve it as usual).`,
      },
    );
  }
  if (stack.status === 4) {
    const last = stack.deploymentStatus.at(-1)?.message;
    const held = snapshotStepHint(last);
    return checkResult(
      id,
      title,
      "high",
      "fail",
      `Portainer reports the last deploy of ${name} failed${last === undefined ? "" : ` ("${last}")`}.`,
      {
        remediation: `${held === undefined ? "" : `${held} `}Look at the stack's containers and logs in Portainer, fix the cause, then run \`opscrew provision${flag}\` (it redeploys the stack) or merge a fix.`,
      },
    );
  }
  if (stack.status === 2) {
    return checkResult(id, title, "high", "fail", `Portainer reports ${name} as stopped.`, {
      remediation: `Run \`opscrew provision${flag}\`: its stack plan starts it again.`,
    });
  }
  return checkResult(id, title, "high", "pass", `${name} is active in Portainer.`);
}

/** A Compose service as far as the checks read it. */
interface Service {
  security_opt?: unknown;
  privileged?: unknown;
  network_mode?: unknown;
  pid?: unknown;
  ipc?: unknown;
  cap_add?: unknown;
  volumes?: unknown;
  ports?: unknown;
  logging?: unknown;
}

/** The host port of a Compose `ports` entry (`undefined` when Docker picks one). */
function hostPort(entry: unknown): number | undefined {
  if (typeof entry === "number") return undefined;
  if (typeof entry === "string") {
    const parts = entry.split("/")[0]?.split(":") ?? [];
    if (parts.length < 2) return undefined;
    const port = Number(parts[parts.length - 2]);
    return Number.isInteger(port) ? port : undefined;
  }
  if (typeof entry === "object" && entry !== null) {
    const published = (entry as { published?: unknown }).published;
    const port = Number(published);
    return published !== undefined && Number.isInteger(port) ? port : undefined;
  }
  return undefined;
}

function mountsDockerSocket(volumes: unknown): boolean {
  if (!Array.isArray(volumes)) return false;
  return volumes.some((volume) => {
    const source =
      typeof volume === "string"
        ? volume.split(":")[0]
        : typeof volume === "object" && volume !== null
          ? (volume as { source?: unknown }).source
          : undefined;
    return typeof source === "string" && /(^|\/)docker\.sock$/.test(source);
  });
}

/** Said of a Swarm stack's hardening: why `no-new-privileges` is not checked there. */
const SWARM_NO_NEW_PRIVILEGES =
  "A Docker Swarm service has no no-new-privileges setting, so OpsCrew does not check it there.";

/** Said of a Swarm stack's hardening: why `swarm-status` may reach Docker's socket. */
const SWARM_STATUS_SOCKET = `${SWARM_STATUS_SERVICE} reads the app's service through a GET-only proxy of Docker's socket (ADR 0036's pattern).`;

/** Whether a preview gate's runner is alone on its network, which leads nowhere. */
function runnerIsAlone(services: Record<string, Service>, networks: unknown): boolean {
  const all = (networks ?? {}) as Record<string, Record<string, unknown> | null>;
  const own = all[PREVIEW_GATE_RUNNER_NETWORK];
  if (own?.internal !== true || own.external !== undefined || own.attachable === true) return false;
  return Object.entries(services).every(([service, spec]) => {
    const on = (spec as { networks?: unknown } | null)?.networks ?? [];
    if (service === PREVIEW_GATE_RUNNER_SERVICE) {
      return isDeepStrictEqual(on, [PREVIEW_GATE_RUNNER_NETWORK]);
    }
    const names = Array.isArray(on) ? on : Object.keys(on);
    return !names.includes(PREVIEW_GATE_RUNNER_NETWORK);
  });
}

/**
 * The hardening of a stack file, service by service: every service runs with
 * `no-new-privileges` (not on a Docker Swarm, `swarm`, whose services have no such setting), none
 * is privileged, shares the host's network, PID or IPC namespace, adds capabilities or mounts the
 * Docker socket, each rotates its logs, and the stack publishes only the host ports the plan's web
 * mode needs. On a Swarm, `caddy` may keep Caddy's one capability and `swarm-status` its socket
 * proxy, each only as OpsCrew renders it (`hasSwarmCaddyCapabilities`, `isSwarmStatusService`).
 * A preview gate's runner reaches Docker (ADR 0026), so no network leads to it or from it, and each of
 * the gate's services has a read-only root filesystem and no capability.
 * `where` names the environment's ` --env <name>` and deploy branch for the remediations.
 */
function fileChecks(
  role: Role,
  name: string,
  file: string | undefined,
  allowedPorts: readonly number[],
  where: { flag: string; branch: string; swarm: boolean },
): CheckResult[] {
  const { flag } = where;
  const id = `stack-${role}-file`;
  const title = `The ${ROLE_LABEL[role]} ${name} is hardened`;
  if (file === undefined) {
    return [
      checkResult(
        id,
        title,
        "medium",
        "skip",
        "Skipped: Portainer did not return the stack file to this token.",
      ),
    ];
  }
  let services: Record<string, Service>;
  let networks: unknown;
  try {
    const document = parse(file) as { services?: unknown; networks?: unknown } | null;
    networks = document?.networks;
    const parsed = document?.services;
    if (typeof parsed !== "object" || parsed === null) throw new Error("no services");
    services = parsed as Record<string, Service>;
  } catch {
    return [
      checkResult(
        id,
        title,
        "medium",
        "fail",
        `OpsCrew cannot read the stack file of ${name} in Portainer as a Compose file.`,
        {
          remediation: `Run \`opscrew drift${flag}\` to see how it differs from what OpsCrew set up, then \`opscrew provision${flag}\` (or merge a change, for the app stack).`,
        },
      ),
    ];
  }
  const problems: { severity: Severity; text: string }[] = [];
  const published: number[] = [];
  let statusProxy = false;
  const gate = role === "preview-gate";
  for (const [service, spec] of Object.entries(services).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof spec !== "object" || spec === null) continue;
    const fields = spec as Record<string, unknown>;
    const isStatus =
      where.swarm && service === SWARM_STATUS_SERVICE && isSwarmStatusService(fields);
    const caddyCapability =
      isStatus || (where.swarm && service === "caddy" && hasSwarmCaddyCapabilities(fields));
    if (isStatus) statusProxy = true;
    const isRunner = gate && service === PREVIEW_GATE_RUNNER_SERVICE;
    if (isRunner && !runnerIsAlone(services, networks)) {
      problems.push({
        severity: "critical",
        text: `${service}, which reaches the Docker socket, is on a network with a way in or out`,
      });
    }
    if (gate && fields.read_only !== true) {
      problems.push({
        severity: "medium",
        text: `${service} can write to its own root filesystem`,
      });
    }
    if (gate && !isDeepStrictEqual(fields.cap_drop, ["ALL"])) {
      problems.push({ severity: "medium", text: `${service} keeps Docker's default capabilities` });
    }
    const options = Array.isArray(spec.security_opt) ? spec.security_opt.map(String) : [];
    if (!where.swarm && !options.some((option) => /^no-new-privileges(:true)?$/.test(option))) {
      problems.push({ severity: "medium", text: `${service} runs without no-new-privileges` });
    }
    if (spec.privileged === true) {
      problems.push({ severity: "critical", text: `${service} runs privileged` });
    }
    for (const field of ["network_mode", "pid", "ipc"] as const) {
      if (spec[field] === "host") {
        problems.push({
          severity: "high",
          text: `${service} shares the host's ${field === "network_mode" ? "network" : field.toUpperCase()}`,
        });
      }
    }
    if (Array.isArray(spec.cap_add) && spec.cap_add.length > 0 && !caddyCapability) {
      problems.push({
        severity: "medium",
        text: `${service} adds capabilities (${spec.cap_add.map(String).join(", ")})`,
      });
    }
    if (mountsDockerSocket(spec.volumes) && !isStatus && !isRunner) {
      problems.push({ severity: "critical", text: `${service} mounts the Docker socket` });
    }
    if (spec.logging === undefined) {
      problems.push({ severity: "low", text: `${service} does not rotate its logs` });
    }
    for (const entry of Array.isArray(spec.ports) ? spec.ports : []) {
      const port = hostPort(entry);
      if (port === undefined || !allowedPorts.includes(port)) {
        problems.push({
          severity: "high",
          text:
            port === undefined
              ? `${service} publishes a port Docker picks on the host`
              : `${service} publishes host port ${port}, which this setup does not use`,
        });
      } else {
        published.push(port);
      }
    }
  }
  const worst = (["critical", "high", "medium", "low"] as const).find((severity) =>
    problems.some((problem) => problem.severity === severity),
  );
  if (worst === undefined) {
    const ports = [...new Set(published)].sort((a, b) => a - b);
    return [
      checkResult(
        id,
        title,
        "medium",
        "pass",
        `Every service runs with ${where.swarm ? "" : "no-new-privileges and "}rotated logs, ${statusProxy ? `none is privileged, none but ${SWARM_STATUS_SERVICE} reaches the Docker socket` : gate ? `none is privileged, none but ${PREVIEW_GATE_RUNNER_SERVICE} reaches the Docker socket, which has no network,` : "none is privileged or reaches the Docker socket"}, and ${ports.length === 0 ? "the stack publishes no host port" : `the stack publishes only host port${ports.length === 1 ? "" : "s"} ${ports.join(", ")}`}.${statusProxy ? ` ${SWARM_STATUS_SOCKET}` : ""}${where.swarm ? ` ${SWARM_NO_NEW_PRIVILEGES}` : ""}`,
      ),
    ];
  }
  return [
    checkResult(
      id,
      title,
      worst,
      worst === "low" ? "warn" : "fail",
      `${problems.map((problem) => problem.text).join("; ")}.`,
      {
        remediation:
          role === "app"
            ? `The deploy workflow writes the app stack's file from OpsCrew's template: run \`opscrew drift${flag}\` to see what changed on the ${where.branch} branch, and merge a change (or re-run the deploy) to write it again.`
            : `Run \`opscrew drift${flag}\` to see how it differs from what OpsCrew set up, then \`opscrew provision${flag}\` to put it back.`,
      },
    ),
  ];
}

/** The app stack is redeployed only through its webhook, never by scheduled Git polling. */
function redeployCheck(
  stack: PortainerStackFacts | undefined,
  flag: string,
): CheckResult | undefined {
  if (stack === undefined) return undefined;
  const auto = stack.autoUpdate;
  const id = "stack-app-redeploy";
  const title = "The app stack redeploys only through its webhook";
  if (auto?.webhook === true && auto.interval === undefined && !auto.forcePullImage) {
    return checkResult(
      id,
      title,
      "medium",
      "pass",
      "Portainer redeploys the app stack only when its webhook is called (no scheduled polling).",
    );
  }
  return checkResult(
    id,
    title,
    "medium",
    "warn",
    auto?.webhook !== true
      ? "The app stack has no webhook, so merged changes do not reach Portainer."
      : "Portainer's redeploy settings of the app stack were changed (scheduled polling or forced image pulls).",
    { remediation: `Run \`opscrew provision${flag}\`: its stack plan puts the webhook back.` },
  );
}

/** OpsCrew's registry entry, when it added one, is still usable on the environment. */
function registryCheck(
  facts: PortainerFacts,
  connection: PortainerConnection,
  environmentId: number,
  flag: string,
): CheckResult | undefined {
  const id = connection.created.registryId;
  if (id === undefined || facts.registryEntries === undefined) return undefined;
  const entry = facts.registryEntries.find((item) => item.id === id);
  const title = "OpsCrew's registry entry lets Portainer pull the private image";
  if (entry === undefined) {
    return checkResult(
      "registry-entry",
      title,
      "high",
      "fail",
      "Portainer no longer has the registry entry OpsCrew added, so it cannot pull the app's private image.",
      { remediation: `Run \`opscrew provision${flag}\`: its stack plan adds it again.` },
    );
  }
  return entry.environments.includes(environmentId)
    ? checkResult(
        "registry-entry",
        title,
        "high",
        "pass",
        `${entry.name} is usable on the environment.`,
      )
    : checkResult(
        "registry-entry",
        title,
        "high",
        "fail",
        `${entry.name} is no longer granted on the environment, so Portainer cannot pull the app's private image.`,
        { remediation: `Run \`opscrew provision${flag}\`: its stack plan grants it again.` },
      );
}

/**
 * Each running service with a login has it set in the app stack's environment (FR-1328), by the
 * stack variables of its secrets ({@link portainerSecretVariables}): each is there, and, with the
 * value key on this computer, not empty (by its keyed fingerprint). Names only, never a value. A
 * Kafka or Redpanda without its login (`hasLogin`) has none; only the app's containers reach
 * it, and no service publishes a port (the stack file's check).
 */
function serviceLoginChecks(
  plan: DeployPlan,
  stack: PortainerStackFacts,
  valueKey: Uint8Array | undefined,
  /** ` --env <name>` for the commands the checks name (`planWhere`). */
  flag: string,
): CheckResult[] {
  const variables = portainerSecretVariables(plan);
  return plan.services
    .filter((service) => service.enabled && hasLogin(service))
    .map((service) => {
      const who = `${serviceSpec(service.kind).title} (${service.name})`;
      const id = `service-${service.name}-login`;
      const title = `${who} requires its login`;
      const login = variables
        .filter((entry) => entry.service === service.name)
        .map((entry) => entry.variable);
      const empty = (name: string) =>
        valueKey !== undefined &&
        stack.envFingerprints?.[name] === valueFingerprint(valueKey, name, "");
      const missing = login.filter((name) => !stack.envKeys.includes(name) || empty(name));
      if (missing.length === 0) {
        return checkResult(
          id,
          title,
          "high",
          "pass",
          `${who} requires its login: ${listText(login)} ${login.length === 1 ? "is" : "are"} set in the app stack's environment.`,
        );
      }
      return checkResult(
        id,
        title,
        "high",
        "fail",
        `The app stack's environment has no value for ${listText(missing)}, so ${who} runs without its login.`,
        {
          remediation: `Run \`opscrew provision${flag}\`: its stack plan sends the service's generated login to the app's stack again (you approve it as usual).`,
        },
      );
    });
}

/**
 * The checks of a preview gate (ADR 0026, its amendment of 2026-12-30): that its stack runs, is
 * hardened, changes only through OpsCrew and shares the Swarm with nothing its terms rule out.
 */
async function previewGateChecks(
  deps: Pick<PhaseDeps, "paths">,
  plan: PreviewGatePlan,
  input: {
    client: PortainerClient;
    connection: PortainerConnection;
    flag: string;
  },
): Promise<CheckResult[]> {
  const { client, connection, flag } = input;
  const name = previewGateStackName(plan.app.name);
  const swarm = await inspectPreviewGate(client, connection.environmentId, plan.app.name);
  const { stack } = swarm;
  const checks = [stackState("preview-gate", name, stack, flag)];
  if (stack !== undefined) {
    checks.push(
      ...fileChecks("preview-gate", name, swarm.compose, [], { flag, branch: "", swarm: true }),
    );
    const outside = stack.gitConfig !== undefined || stack.autoUpdate !== undefined;
    checks.push(
      checkResult(
        "stack-preview-gate-static",
        "The preview gate changes only through OpsCrew",
        "high",
        outside ? "fail" : "pass",
        outside
          ? `Portainer's stack ${name} comes from Git or has a webhook, so it can change without your approval.`
          : `${name} is a static stack: no repository and no webhook changes it.`,
        outside
          ? {
              remediation: `Remove the stack in Portainer, then run \`opscrew provision${flag}\`: it creates the gate again (you approve it as usual).`,
            }
          : {},
      ),
    );
  }
  const title = "Nothing the preview gate may not reach runs on its Swarm";
  try {
    const { stacks, containers } = await requirePreviewSwarm(deps.paths, plan, {
      facts: swarm,
      connection,
      again: `opscrew secure${flag}`,
    });
    const beside = [...stacks, ...containers];
    checks.push(
      checkResult(
        "preview-gate-neighbours",
        title,
        "critical",
        "pass",
        beside.length === 0
          ? "The Swarm runs the gate and its previews only."
          : `Beside the gate and its previews the Swarm runs ${listText(beside)}, as you approved it.`,
      ),
    );
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    checks.push(
      checkResult(
        "preview-gate-neighbours",
        title,
        "critical",
        "fail",
        error.message.replace(/ Nothing was changed\.$/, ""),
        error.hint === undefined ? {} : { remediation: error.hint },
      ),
    );
  }
  return checks;
}

/**
 * `opscrew secure` for the user's Portainer (FR-1015): read-only checks of how OpsCrew reaches
 * Portainer (HTTPS with the confirmed certificate), of Portainer itself as far as the app needs it,
 * and of the app and its stacks: that they run, are hardened (no-new-privileges, no privileged
 * service, no host namespaces or Docker socket, rotated logs, only the host ports the web mode
 * needs), redeploy only through the webhook, and can pull the private image. The host itself is
 * the user's: OpsCrew checks and changes nothing there. No address, token or value is returned.
 */
export async function portainerSecurityChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<PortainerServices, "client"> = {},
): Promise<{ checks: CheckResult[]; skipped?: string }> {
  const target = portainerTarget(plan.target);
  const { flag } = await planWhere(deps.paths.root, plan);
  // Without the connection or the token there is nothing to ask Portainer: the checks are skipped
  // with the reason, and the rest of the report is written as usual.
  if ((await readPortainerConnection(deps.paths)) === undefined) {
    return {
      checks: [],
      skipped: `OpsCrew does not know how to reach your Portainer on this computer. Run \`opscrew secure${flag}\` on the computer that ran \`opscrew provision${flag}\` (its \`${toPosixRelative(deps.paths.root, serverAddressesFile(deps.paths))}\` holds Portainer's address and confirmed certificate).`,
    };
  }
  if (!deps.env[PORTAINER_TOKEN_VAR]?.trim()) {
    return {
      checks: [],
      skipped: `${PORTAINER_TOKEN_VAR} is not set, so OpsCrew cannot read the app's stacks from your Portainer. Set it to your Portainer access token and run \`opscrew secure${flag}\` again.`,
    };
  }
  let connection: PortainerConnection;
  try {
    connection = await requirePortainerConnection(deps, plan);
  } catch (error) {
    if (!(error instanceof PortainerEnvironmentError)) throw error;
    return { checks: [], skipped: deps.redactor.redact(`${error.mismatch} ${error.hint}`) };
  }
  // With the value key (never made here), an empty login shows by its fingerprint.
  const valueKey = (await exists(portainerValueKeyFile(deps.paths)))
    ? await ensurePortainerValueKey(deps)
    : undefined;
  const { client, facts } = await inspectRecordedPortainer(deps, {
    plan,
    target,
    connection,
    token: requirePortainerToken(deps),
    client: services.client,
    ...(valueKey !== undefined ? { valueKey } : {}),
    step: "Checking the app's stacks in your Portainer (read-only)",
    phase: "secure",
    detail: "secure",
  });
  const redacted = (item: CheckResult) => editCheckText(item, deps.redactor.redact);
  const checks: CheckResult[] = [
    checkResult(
      "portainer-connection",
      "OpsCrew reaches Portainer only with its confirmed certificate",
      "high",
      "pass",
      client.pinned
        ? "OpsCrew talks to Portainer over HTTPS and checks the certificate you confirmed on every connection."
        : "Portainer runs on this computer, so OpsCrew talks to it over plain HTTP that never leaves the computer.",
    ),
  ];
  if (facts.findings.length > 0) {
    for (const [index, finding] of facts.findings.entries()) {
      checks.push(
        checkResult(
          `portainer-${finding.code}${index === 0 ? "" : `-${index}`}`,
          "Portainer can run the app as OpsCrew set it up",
          "high",
          "fail",
          finding.message,
          { remediation: finding.hint },
        ),
      );
    }
    return { checks: checks.map(redacted) };
  }
  if (hasPreviewGate(plan)) {
    checks.push(...(await previewGateChecks(deps, plan, { client, connection, flag })));
    return { checks: checks.map(redacted) };
  }
  const names = opscrewNames(plan.app.name);
  for (const role of rolesFor(target)) {
    const name =
      role === "app" ? names.app : role === "updater" ? names.updater : names.tunnelConnector;
    const stack = recordedStack(connection, facts, role);
    checks.push(stackState(role, name, stack, flag));
    if (stack !== undefined) {
      const allowedPorts =
        role === "app"
          ? [
              ...new Set([
                ...(webProcessOf(plan) === undefined ? [] : publishedPorts(target)),
                ...(target.swarm === true ? allPublicPortsOf(plan).map((p) => p.port) : []),
              ]),
            ]
          : [];
      checks.push(
        ...fileChecks(role, name, stack.file, allowedPorts, {
          flag,
          branch: portainerDeployBranch(plan),
          swarm: target.swarm === true,
        }),
      );
    }
  }
  const appStack = recordedStack(connection, facts, "app");
  const redeploy = redeployCheck(appStack, flag);
  if (redeploy !== undefined) checks.push(redeploy);
  const registry = registryCheck(facts, connection, target.environmentId, flag);
  if (registry !== undefined) checks.push(registry);
  if (appStack !== undefined) checks.push(...serviceLoginChecks(plan, appStack, valueKey, flag));
  // L4: verify static non-Git Swarm autoscaler stack (`opscrew-<app>-scaler`) hardening.
  if (target.swarm === true && plan.scaling?.swarmAutoscale !== undefined) {
    const scalerName = swarmScalerStackName(plan.app.name);
    const scalerStack = facts.stacks.find((s) => s.name === scalerName);
    if (scalerStack === undefined) {
      checks.push(
        checkResult(
          "stack-scaler",
          `Swarm autoscaler stack ${scalerName} is installed and hardened`,
          "high",
          "fail",
          `Portainer has no static Swarm autoscaler stack ${scalerName}.`,
          { remediation: `Run \`opscrew provision${flag}\` to install ${scalerName}.` },
        ),
      );
    } else if (scalerStack.status !== 1) {
      checks.push(
        checkResult(
          "stack-scaler",
          `Swarm autoscaler stack ${scalerName} is installed and hardened`,
          "high",
          "fail",
          `Swarm autoscaler stack ${scalerName} is not active in Portainer (status ${scalerStack.status}).`,
          { remediation: `Run \`opscrew provision${flag}\` to restore ${scalerName}.` },
        ),
      );
    } else {
      const compose = scalerStack.file ?? "";
      const problems: string[] = [];
      if (scalerStack.gitConfig !== undefined) problems.push("is Git-backed instead of static");
      if (!compose.includes(SWARM_SCALER_MANAGED_MARKER))
        problems.push("lacks OpsCrew managed marker");
      if (compose.includes("PORTAINER_API_KEY")) problems.push("contains PORTAINER_API_KEY");
      if (!compose.includes("read_only: true")) problems.push("is missing read_only: true");
      if (!compose.includes("cap_drop:")) problems.push("is missing cap_drop: ALL");
      if (!compose.includes("node.role == manager")) problems.push("is not manager-pinned");
      if (!compose.includes("internal: true")) problems.push("is missing internal: true network");
      if (/^\s+ports:/m.test(compose)) problems.push("publishes ports");
      checks.push(
        problems.length === 0
          ? checkResult(
              "stack-scaler",
              `Swarm autoscaler stack ${scalerName} is installed and hardened`,
              "high",
              "pass",
              `${scalerName} is active, static (non-Git), manager-pinned, read-only, internal-only, and holds no PORTAINER_API_KEY.`,
            )
          : checkResult(
              "stack-scaler",
              `Swarm autoscaler stack ${scalerName} is installed and hardened`,
              "high",
              "fail",
              `${scalerName} failed hardening checks: ${problems.join(", ")}.`,
              { remediation: `Run \`opscrew provision${flag}\` to redeploy ${scalerName}.` },
            ),
      );
    }
  }
  return { checks: checks.map(redacted) };
}
