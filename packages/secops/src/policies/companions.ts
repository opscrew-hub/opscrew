import type { PolicyResult, Severity } from "@opscrew/contracts";
import {
  AbsContainerPathSchema,
  COMPANION_CAP_ALLOWLIST,
  CompanionImageSchema,
  type DeployPlan,
  forbiddenCompanionEnvNameReason,
  MAX_PUBLIC_PORTS,
  onOneServer,
} from "@opscrew/plan-schema";

const ALLOWED_CAPS = new Set<string>(COMPANION_CAP_ALLOWLIST);
const RESERVED_EDGE_PORTS = new Set(["tcp:22", "tcp:80", "tcp:443", "udp:443"]);

function policy(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
  resource = "companions",
): PolicyResult {
  return { policyId, title, severity, passed, message, resource };
}

/** The app's own `capAdd` entries outside the allowlist, as violations (#259). */
function appCapViolations(capAdd: unknown): string[] {
  if (!Array.isArray(capAdd)) return [];
  return capAdd
    .filter((cap) => typeof cap !== "string" || !ALLOWED_CAPS.has(cap))
    .map((cap) => `app: disallowed capability "${String(cap)}"`);
}

/**
 * The capability policy (`companions-hardened-no-privileged`) over the enabled companions'
 * `violations`, and with `app.capAdd` the app's too, named in its title and resource.
 */
function privilegePolicy(violations: string[], companions: number, appCaps: boolean): PolicyResult {
  const subject = !appCaps ? "Companions" : companions > 0 ? "The app and companions" : "The app";
  const passing = !appCaps
    ? "All enabled companions drop all capabilities, stay on the isolated app network, and request only allowlisted capabilities."
    : `${subject} drop all capabilities and add back only allowlisted ones.`;
  return policy(
    "companions-hardened-no-privileged",
    `${subject} ${subject === "The app" ? "runs" : "run"} hardened without privileged mode, host namespaces, or unsafe capabilities`,
    "critical",
    violations.length === 0,
    violations.length === 0
      ? passing
      : `Blocked unsafe ${appCaps ? "container" : "companion container"} privilege(s): ${violations.join("; ")}.`,
    companions > 0 ? "companions" : "app",
  );
}

/**
 * Deterministic SecOps policy checks for multi-container companion services (`plan.companions`,
 * Feature 070, FR-7003, FR-7004, FR-7007), and the app's own `capAdd` against the same
 * capability allowlist (#259).
 *
 * Evaluates raw fields defensively so these rules still block unsafe companion definitions even
 * when a caller bypasses `@opscrew/plan-schema` validation. Returns `[]` when `companions` is
 * absent or has no enabled companions and `app.capAdd` is absent; with `app.capAdd` alone, only
 * the capability policy.
 */
export function evaluateCompanionPolicies(
  deployPlan: Pick<DeployPlan, "app" | "target" | "deploy" | "companions">,
): PolicyResult[] {
  const appCapAdd = (deployPlan.app as { capAdd?: unknown } | undefined)?.capAdd;
  const appCaps = appCapAdd !== undefined;
  const rawCompanions = deployPlan.companions as unknown;
  const enabled: Record<string, unknown>[] = [];
  for (const item of Array.isArray(rawCompanions) ? rawCompanions : []) {
    if (item !== null && typeof item === "object") {
      const record = item as Record<string, unknown>;
      if (record.enabled !== false) enabled.push(record);
    }
  }
  if (enabled.length === 0) {
    return appCaps ? [privilegePolicy(appCapViolations(appCapAdd), 0, true)] : [];
  }

  const results: PolicyResult[] = [];

  // 1. Every companion image must be pinned by immutable SHA-256 digest.
  const unpinned: string[] = [];
  for (const [index, companion] of enabled.entries()) {
    const name = typeof companion.name === "string" ? companion.name : `companions[${index}]`;
    const parsed = CompanionImageSchema.safeParse(companion.image);
    if (!parsed.success) {
      unpinned.push(`${name} (${parsed.error.issues[0]?.message ?? "invalid image reference"})`);
    }
  }
  results.push(
    policy(
      "companions-digest-pinned",
      "Companion images are pinned by SHA-256 digest",
      "critical",
      unpinned.length === 0,
      unpinned.length === 0
        ? `All ${enabled.length} enabled companion ${enabled.length === 1 ? "image is" : "images are"} pinned by immutable SHA-256 digest.`
        : `Blocked unpinned or invalid companion image(s): ${unpinned.join("; ")}. Pin every companion image with repository, tag, and sha256:<64 hex digits> digest.`,
    ),
  );

  // 2. No privileged mode, host namespaces, or disallowed Linux capabilities.
  const privilegeViolations: string[] = [];
  for (const [index, companion] of enabled.entries()) {
    const name = typeof companion.name === "string" ? companion.name : `companions[${index}]`;
    if (companion.privileged === true) {
      privilegeViolations.push(`${name}: privileged mode is forbidden`);
    }
    const netMode = companion.network_mode ?? companion.networkMode;
    if (netMode === "host") {
      privilegeViolations.push(`${name}: network_mode host is forbidden`);
    }
    const pidMode = companion.pid ?? companion.pidMode;
    if (pidMode === "host") {
      privilegeViolations.push(`${name}: host PID namespace is forbidden`);
    }
    if (Array.isArray(companion.capAdd)) {
      for (const cap of companion.capAdd) {
        if (typeof cap !== "string" || !ALLOWED_CAPS.has(cap)) {
          privilegeViolations.push(`${name}: disallowed capability "${String(cap)}"`);
        }
      }
    }
  }
  privilegeViolations.push(...appCapViolations(appCapAdd));
  results.push(privilegePolicy(privilegeViolations, enabled.length, appCaps));

  // 3. No raw Docker socket or sensitive host/system mount paths in volumes or tmpfs.
  const mountViolations: string[] = [];
  for (const [index, companion] of enabled.entries()) {
    const name = typeof companion.name === "string" ? companion.name : `companions[${index}]`;
    if (Array.isArray(companion.volumes)) {
      for (const rawMount of companion.volumes) {
        if (rawMount === null || typeof rawMount !== "object") {
          mountViolations.push(`${name}: invalid volume mount entry`);
          continue;
        }
        const mount = rawMount as Record<string, unknown>;
        if (typeof mount.source === "string" && mount.source.includes("docker.sock")) {
          mountViolations.push(`${name}: raw docker.sock mount "${mount.source}" is forbidden`);
        }
        const parsedTarget = AbsContainerPathSchema.safeParse(mount.target);
        if (!parsedTarget.success) {
          mountViolations.push(
            `${name}: unsafe volume target "${String(mount.target)}" (${parsedTarget.error.issues[0]?.message ?? "invalid path"})`,
          );
        }
      }
    }
    if (Array.isArray(companion.tmpfs)) {
      for (const rawPath of companion.tmpfs) {
        const parsedPath = AbsContainerPathSchema.safeParse(rawPath);
        if (!parsedPath.success) {
          mountViolations.push(
            `${name}: unsafe tmpfs path "${String(rawPath)}" (${parsedPath.error.issues[0]?.message ?? "invalid path"})`,
          );
        }
      }
    }
  }
  results.push(
    policy(
      "companions-no-docker-socket-or-system-mounts",
      "Companion volume and tmpfs mounts exclude docker.sock and sensitive system paths",
      "critical",
      mountViolations.length === 0,
      mountViolations.length === 0
        ? "All companion volume and tmpfs paths target safe, isolated container paths."
        : `Blocked unsafe companion mount path(s): ${mountViolations.join("; ")}.`,
    ),
  );

  // 4. Constitution IV: literal `env` contains no secrets or reserved keys; `envFrom` names declared app.env keys.
  const appEnvNames = new Set((deployPlan.app?.env ?? []).map((entry) => entry.name));
  const envViolations: string[] = [];
  for (const [index, companion] of enabled.entries()) {
    const name = typeof companion.name === "string" ? companion.name : `companions[${index}]`;
    if (
      companion.env !== undefined &&
      companion.env !== null &&
      typeof companion.env === "object"
    ) {
      for (const key of Object.keys(companion.env as Record<string, unknown>)) {
        const reason = forbiddenCompanionEnvNameReason(key);
        if (reason !== undefined) {
          envViolations.push(`${name}.env.${key}: ${reason}`);
        }
      }
    }
    if (Array.isArray(companion.envFrom)) {
      for (const rawKey of companion.envFrom) {
        if (typeof rawKey !== "string" || !appEnvNames.has(rawKey)) {
          envViolations.push(`${name}.envFrom: "${String(rawKey)}" is not declared in app.env`);
        }
      }
    }
  }
  results.push(
    policy(
      "companions-env-non-secret",
      "Companion literal env contains no secrets and envFrom references declared app.env entries",
      "critical",
      envViolations.length === 0,
      envViolations.length === 0
        ? "Companion literal env variables are non-secret and all envFrom references match app.env."
        : `Blocked unsafe companion environment configuration: ${envViolations.join("; ")}.`,
    ),
  );

  // 5. Public ports on companions require single-server target, recreate strategy, no collisions, and <= MAX_PUBLIC_PORTS.
  const claimed = new Map<string, string>();
  for (const entry of deployPlan.app?.publicPorts ?? []) {
    claimed.set(`${entry.protocol}:${entry.port}`, "app.publicPorts");
  }
  const portViolations: string[] = [];
  let companionPortCount = 0;
  for (const [index, companion] of enabled.entries()) {
    const name = typeof companion.name === "string" ? companion.name : `companions[${index}]`;
    if (!Array.isArray(companion.publicPorts)) continue;
    for (const rawPort of companion.publicPorts) {
      if (rawPort === null || typeof rawPort !== "object") continue;
      const entry = rawPort as { port?: unknown; protocol?: unknown };
      if (
        typeof entry.port !== "number" ||
        (entry.protocol !== "tcp" && entry.protocol !== "udp")
      ) {
        portViolations.push(`${name}: invalid publicPorts entry`);
        continue;
      }
      companionPortCount += 1;
      const key = `${entry.protocol}:${entry.port}`;
      if (RESERVED_EDGE_PORTS.has(key)) {
        portViolations.push(
          `${name}: port ${entry.port}/${entry.protocol} collides with SSH or web edge`,
        );
      } else if (claimed.has(key)) {
        portViolations.push(
          `${name}: port ${entry.port}/${entry.protocol} collides with ${claimed.get(key)}`,
        );
      } else {
        claimed.set(key, `companion "${name}"`);
      }
    }
  }
  if (companionPortCount > 0) {
    const provider = deployPlan.target?.provider ?? "unknown";
    if (!onOneServer(provider)) {
      portViolations.push(
        `companion publicPorts require a single-server target (got "${provider}")`,
      );
    }
    if (deployPlan.deploy?.strategy !== "recreate") {
      portViolations.push(
        `deploy.strategy must be "recreate" when companions expose publicPorts (got "${String(deployPlan.deploy?.strategy)}")`,
      );
    }
    if (claimed.size > MAX_PUBLIC_PORTS) {
      portViolations.push(
        `combined publicPorts count (${claimed.size}) exceeds the limit of ${MAX_PUBLIC_PORTS}`,
      );
    }
    results.push(
      policy(
        "companions-public-ports-declared-and-recreate",
        "Companion public ports are conflict-free on a single server with recreate deploys",
        "high",
        portViolations.length === 0,
        portViolations.length === 0
          ? `Declared ${companionPortCount} companion public ${companionPortCount === 1 ? "port" : "ports"} on ${deployPlan.target.provider} with deploy.strategy "recreate" and no port collisions.`
          : `Blocked unsafe companion publicPorts configuration: ${portViolations.join("; ")}.`,
      ),
    );
  }

  return results;
}
